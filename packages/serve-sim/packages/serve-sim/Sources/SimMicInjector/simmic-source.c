// Audio source and hook health.
//
// Default source: the shared ring that SimMicHelper writes
// (include/ServeSimMicRing.h). This process only opens it (SimMicHelper
// creates and unlinks it). Each IOProc has its own reader (SimMicReader),
// which mixes to mono and resamples to the device rate with linear
// interpolation. A reader emits exact silence when there is no ring, the
// helper is inactive or stale, or it has no data yet.
//
// The ring has no shared read position, so SimMicHelper cannot pace its
// writes by a reader. After a resync the reader waits until one callback's
// frames plus CUSHION_FRAMES are buffered, and then keeps the cushion in
// hand: writes may arrive in chunks of up to 40 ms without an underrun. An
// underrun gives silence until the cushion is back. A file then goes on at the
// frame it stopped at, and a live microphone at the newest sound.
//
// A diagnostic build (SIMMIC_DIAGNOSTICS=1 in build.sh) also has
// SIMMIC_SOURCE=tone, a built-in sine (SIMMIC_TONE_HZ, default 440). The
// release build has no source but the ring.
//
// A 250 ms timer on a utility queue (never the audio thread) opens the ring,
// maps a new one when the helper is replaced, and mirrors this process's hook
// health into the ring header. An old mapping is unmapped only when no audio
// thread can still be reading it (two reader epochs).

#include "simmic.h"

#include <dispatch/dispatch.h>
#include <errno.h>
#include <fcntl.h>
#include <mach/mach_time.h>
#include <math.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

#define DEFAULT_SHM_NAME "/dev.expo.serve-sim.mic"
#define TICK_NS (250ull * NSEC_PER_MSEC)
#define REOPEN_STALE_NS (2000ull * NSEC_PER_MSEC)  // also look for a new ring after 2 s of no writes
// While the helper is idle (`active` is 0) it does not write, so the check
// above would map the ring again every 2 s in every app. Idle rings get the
// same identity check at this lower rate.
#define IDLE_CHECK_NS (5000ull * NSEC_PER_MSEC)
#define CUSHION_FRAMES 1920u                       // 40 ms at 48 kHz
// A reader with no position starts a file clip at `startFrame` (exact frame
// 0) when the clip started at most this long ago. Later, it joins at the
// newest frame, like a live microphone.
#define FILE_START_AGE_FRAMES 9600u                // 200 ms at 48 kHz
// The same limit in ring frames, as `writeFrame - startFrame`. A clip that is
// `t` old has at most 48000 * t paced frames, plus the frames the writer
// publishes with no wait: the start burst and, after a short non-looping clip,
// the EOF zero pad. The burst can pass its size by less than one chunk, and
// the pacing runs at most one chunk ahead. Without the burst and the pad in
// this limit, a 75-80 ms clip plus its pad passed it before the first
// callback, and the recording was silent.
// @ref LLP 0026#ios-injector-and-ring — the catch-up window covers the burst and the EOF pad
#define FILE_START_CATCHUP_FRAMES                                              \
  (FILE_START_AGE_FRAMES + SIMMIC_PLAY_BURST_FRAMES + SIMMIC_EOF_PAD_FRAMES + \
   2u * SIMMIC_CHUNK_FRAMES)
// The writer may be writing up to this many frames past writeFrame. Data
// further than CAPACITY - OVERRUN_MARGIN behind writeFrame can be overwritten.
#define OVERRUN_MARGIN 4800u
#define SAFE_SPAN (SIMMIC_CAPACITY_FRAMES - OVERRUN_MARGIN)
// A reader that starts at `startFrame` stays up to this far behind the writer.
_Static_assert(FILE_START_CATCHUP_FRAMES <= SAFE_SPAN,
               "the file catch-up window must fit in the readable part of the ring");

#pragma mark - Hook health

// This process's health. Hooks update it with atomics only (some run on the
// audio thread). Only the timer writes it into the ring header.
static _Atomic uint32_t g_health;
static _Atomic uint32_t g_fake_reads;
static _Atomic uint32_t g_wraps;

void simmic_health_set(uint32_t flags) {
  atomic_fetch_or_explicit(&g_health, flags, memory_order_relaxed);
}

void simmic_health_count_fake_prop_read(void) {
  if (atomic_fetch_add_explicit(&g_fake_reads, 1, memory_order_relaxed) == 0) {
    simmic_health_set(SIMMIC_HEALTH_FAKE_PROP_READ);
  }
}

void simmic_health_count_ioproc_wrap(void) {
  atomic_fetch_add_explicit(&g_wraps, 1, memory_order_relaxed);
}

uint32_t simmic_get_hook_health(void) {
  return atomic_load_explicit(&g_health, memory_order_relaxed);
}

#pragma mark - Ring mapping

// The mapped ring, NULL when there is none. Written by the timer only.
// The timer runs on its own serial queue, so the timer state below needs no
// lock.
static _Atomic(SimMicRingHeader *) g_ring;

// Reader epochs. An audio thread counts itself in g_readers[g_epoch & 1],
// checks that the epoch did not change meanwhile, then loads g_ring, and
// leaves after its last access. The timer swaps g_ring, then advances
// g_epoch, and unmaps the old mapping only when the old epoch has no readers.
// It swaps again only after that, so every reader that can hold the current
// mapping counts in the current epoch's slot. All seq_cst.
static _Atomic uint32_t g_epoch;
static _Atomic uint32_t g_readers[2];

// Retries only when the timer advanced the epoch in between (at most once
// per 250 ms).
static SimMicRingHeader *reader_enter(uint32_t *slot) {
  for (;;) {
    uint32_t e = atomic_load(&g_epoch);
    *slot = e & 1u;
    atomic_fetch_add(&g_readers[*slot], 1);
    if (atomic_load(&g_epoch) == e) return atomic_load(&g_ring);
    atomic_fetch_sub(&g_readers[*slot], 1);
  }
}

static void reader_exit(uint32_t slot) { atomic_fetch_sub(&g_readers[slot], 1); }

// Timer queue only.
static char g_name[64];
static int g_draining;  // the last swap's old epoch still has readers
static SimMicRingHeader *g_retired;  // unmapped when it drains; NULL after a swap from no ring
static uint32_t g_retired_slot;
static uint64_t g_retired_ns;
static uint32_t g_flushed_health, g_flushed_reads, g_flushed_wraps;
static uint64_t g_stale_check_ns;
static mach_timebase_info_data_t g_tb;
static dispatch_source_t g_timer;

static uint64_t now_ns(void) {
  uint64_t t = mach_absolute_time();
  return t / g_tb.denom * g_tb.numer + t % g_tb.denom * g_tb.numer / g_tb.denom;
}

static SimMicRingHeader *map_ring(void) {
  int fd = shm_open(g_name, O_RDWR, 0);
  if (fd < 0) return NULL;
  struct stat st;
  if (fstat(fd, &st) != 0 || st.st_size < (off_t)SIMMIC_SHM_SIZE) {
    close(fd);
    return NULL;
  }
  void *mem = mmap(NULL, SIMMIC_SHM_SIZE, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  close(fd);
  if (mem == MAP_FAILED) return NULL;
  if (!SimMicRingHeaderValid(mem)) {  // not written yet, or another version
    munmap(mem, SIMMIC_SHM_SIZE);
    return NULL;
  }
  return mem;
}

static int owner_alive(const SimMicRingHeader *h) {
  pid_t pid = (pid_t)h->ownerPid;
  return pid <= 0 || kill(pid, 0) == 0 || errno != ESRCH;
}

static int writer_stale(SimMicRingHeader *h, uint64_t now, uint64_t limit) {
  uint64_t last = atomic_load_explicit(&h->lastWriteNs, memory_order_acquire);
  return last == 0 || (now > last && now - last > limit);
}

// 1 when two mappings are the same shm object (a killed helper leaves its
// ring behind until the next helper replaces it). The same object shows the
// same lastWriteNs in both mappings while the first one does not change.
static int same_object(SimMicRingHeader *a, SimMicRingHeader *b) {
  if (a->ownerPid != b->ownerPid) return 0;
  for (int i = 0; i < 8; i++) {
    uint64_t x = atomic_load(&a->lastWriteNs);
    uint64_t y = atomic_load(&b->lastWriteNs);
    uint64_t z = atomic_load(&a->lastWriteNs);
    if (x == z) return x == y;
  }
  return 1;  // too busy to tell: keep the mapping we have
}

static void attach_health(SimMicRingHeader *h) {
  atomic_fetch_add_explicit(&h->hookAppCount, 1, memory_order_relaxed);
  atomic_store_explicit(&h->lastHookPid, (uint32_t)getpid(), memory_order_relaxed);
  g_flushed_health = 0;
  g_flushed_reads = 0;
  g_flushed_wraps = 0;
}

static void sync_health(SimMicRingHeader *h) {
  if (h == NULL) return;
  uint32_t health = atomic_load_explicit(&g_health, memory_order_relaxed);
  if ((health & ~g_flushed_health) != 0) {
    atomic_fetch_or_explicit(&h->hookFlags, health, memory_order_relaxed);
    g_flushed_health |= health;
  }
  uint32_t r = atomic_load_explicit(&g_fake_reads, memory_order_relaxed);
  uint32_t w = atomic_load_explicit(&g_wraps, memory_order_relaxed);
  if (r != g_flushed_reads) {
    atomic_fetch_add_explicit(&h->fakePropReadCount, r - g_flushed_reads, memory_order_relaxed);
    g_flushed_reads = r;
  }
  if (w != g_flushed_wraps) {
    atomic_fetch_add_explicit(&h->ioProcWrapCount, w - g_flushed_wraps, memory_order_relaxed);
    g_flushed_wraps = w;
  }
}

// Timer queue only. `now` is a parameter so that a test can pass the time.
static void tick_at(uint64_t now) {
  if (g_draining && now - g_retired_ns >= TICK_NS && atomic_load(&g_readers[g_retired_slot]) == 0) {
    if (g_retired) munmap(g_retired, SIMMIC_SHM_SIZE);
    g_retired = NULL;
    g_draining = 0;
  }
  SimMicRingHeader *cur = atomic_load(&g_ring);
  int lost = cur == NULL || !SimMicRingHeaderValid(cur) || !owner_alive(cur);
  // The owner PID is alive and the header is valid, but nothing is written:
  // maybe a new helper made a new ring with this name. The old helper can be
  // idle, not reaped, or still running, or another process can have its PID,
  // so only a second mapping of the name can tell. An app that stays on the
  // unlinked ring records silence, and its lastReadNs never wakes an armed
  // file in the new helper.
  // @ref LLP 0026#ios-injector-and-ring — an idle ring gets an identity check every 5 s
  int stale = 0;
  if (!lost && writer_stale(cur, now, REOPEN_STALE_NS)) {
    int idle = atomic_load_explicit(&cur->active, memory_order_relaxed) == 0;
    if (now - g_stale_check_ns > (idle ? IDLE_CHECK_NS : REOPEN_STALE_NS)) {
      stale = 1;
      g_stale_check_ns = now;
    }
  }
  // One swap at a time: the old epoch must drain before the next swap.
  if ((lost || stale) && !g_draining) {
    SimMicRingHeader *next = map_ring();
    if (next && cur && SimMicRingHeaderValid(cur) && same_object(cur, next)) {
      munmap(next, SIMMIC_SHM_SIZE);
      next = NULL;
    }
    if (next) {
      atomic_store(&g_ring, next);
      uint32_t old = atomic_fetch_add(&g_epoch, 1) & 1u;
      g_draining = 1;
      g_retired = cur;
      g_retired_slot = old;
      g_retired_ns = now;
      g_stale_check_ns = now;  // this mapping is new: its first identity check is one interval away
      attach_health(next);
      simmic_log("source: ring %s mapped, owner %u", g_name, next->ownerPid);
    }
  }
  sync_health(atomic_load(&g_ring));
}

static void tick(void *ctx) {
  (void)ctx;
  tick_at(now_ns());
}

#pragma mark - Reader (audio thread)

#if SIMMIC_DIAGNOSTICS
static int g_tone;
static double g_tone_hz = 440.0;
#endif

void simmic_reader_resync(SimMicReader *r) {
  atomic_store_explicit(&r->resync, 1, memory_order_relaxed);
}

static inline float ring_mono(const int16_t *s, uint64_t frame) {
  const int16_t *p = s + (frame % SIMMIC_CAPACITY_FRAMES) * SIMMIC_CHANNELS;
  int16_t l = __atomic_load_n(&p[0], __ATOMIC_RELAXED);
  int16_t r = __atomic_load_n(&p[1], __ATOMIC_RELAXED);
  return ((float)l + (float)r) * (0.5f / 32768.0f);
}

static void silence(float *out, uint32_t frames) { memset(out, 0, frames * sizeof(float)); }

static void read_ring(SimMicReader *r, SimMicRingHeader *h, float *out, uint32_t frames,
                      double rate) {
  if (h == NULL || !SimMicRingHeaderValid(h)) {
    r->synced = 0;
    r->pinned = 0;
    silence(out, frames);
    return;
  }
  uint64_t now = now_ns();
  // Publish reader heartbeat even while active == 0 so an armed file source
  // wakes up immediately when an app begins recording.
  atomic_store_explicit(&h->lastReadNs, now, memory_order_release);
  atomic_thread_fence(memory_order_acquire);
  uint32_t owner = h->ownerPid;
  uint32_t gen = atomic_load_explicit(&h->streamGen, memory_order_acquire);
  if ((const void *)h != r->ring || owner != r->owner || gen != r->gen) {
    r->synced = 0;
    r->pinned = 0;
  }
  if (!atomic_load_explicit(&h->active, memory_order_acquire) ||
      writer_stale(h, now, SIMMIC_STALE_NS)) {
    r->synced = 0;
    r->pinned = 0;
    silence(out, frames);
    return;
  }

  double step = (double)SIMMIC_SAMPLE_RATE / rate;  // ring frames per output frame
  // Linear interpolation reads frame floor(pos) and the one after it, and
  // advancing `r->read` consumes floor(frac + frames * step) frames. Both
  // stay within `need_d` since frac < 1.
  double need_d =
      fmax(1.0 + (double)(frames - 1) * step + 2.0, 1.0 + (double)frames * step);
  if (!isfinite(step) || !isfinite(need_d) || need_d > (double)SAFE_SPAN) {
    r->synced = 0;
    r->pinned = 0;
    silence(out, frames);
    return;
  }
  uint64_t need = (uint64_t)need_d;
  uint64_t target = need <= SAFE_SPAN - CUSHION_FRAMES ? need + CUSHION_FRAMES : SAFE_SPAN;
  if (need > target) {  // a callback longer than the ring can hold
    r->synced = 0;
    r->pinned = 0;
    silence(out, frames);
    return;
  }

  uint64_t w = atomic_load_explicit(&h->writeFrame, memory_order_acquire);
  // A live mic does not replay old sound, and a slow reader must not read
  // samples the writer has overwritten: start again at the newest frame.
  // For a freshly started/resumed file clip (within FILE_START_CATCHUP_FRAMES),
  // start at `startFrame` so the recording receives exact frame 0 with no clipped
  // opening burst. The window is at most SAFE_SPAN (static assert above).
  // A reader that a resync stopped and started again (AudioDeviceStop, then a
  // new start) on the same ring, owner, and stream has already played from
  // `startFrame`: it joins at the writer, so the file does not play again.
  // A new stream (the file starts or resumes) bumps `gen` and catches up.
  if (!r->synced) {
    uint32_t src_kind = atomic_load_explicit(&h->sourceKind, memory_order_acquire);
    uint64_t sf = atomic_load_explicit(&h->startFrame, memory_order_acquire);
    int same_stream = r->rejoin && (const void *)h == r->ring && owner == r->owner && gen == r->gen;
    r->rejoin = 0;
    if (!same_stream && src_kind == SIMMIC_SOURCE_FILE && sf != SIMMIC_NO_START_FRAME && w >= sf &&
        w - sf <= FILE_START_CATCHUP_FRAMES) {
      r->read = sf;
      r->frac = 0;
      r->synced = 1;
      r->priming = (w - sf) < target;
      r->pinned = r->priming;
      r->ring = h;
      r->owner = owner;
      r->gen = gen;
    } else {
      r->read = w;
      r->frac = 0;
      r->synced = 1;
      r->priming = 1;
      r->pinned = 0;
      r->ring = h;
      r->owner = owner;
      r->gen = gen;
    }
  } else if (w < r->read || ((!r->priming || r->pinned) && w - r->read > SAFE_SPAN)) {
    r->read = w;
    r->frac = 0;
    r->synced = 1;
    r->priming = 1;
    r->pinned = 0;
    r->ring = h;
    r->owner = owner;
    r->gen = gen;
  }
  uint64_t avail = w - r->read;
  if (r->priming) {
    // A pinned reader keeps its position. Another one plays only the newest frames.
    if (avail < target) {
      silence(out, frames);
      return;
    }
    if (!r->pinned) {
      r->read = w - target;
      r->frac = 0;
      avail = target;
    }
    r->priming = 0;
    r->pinned = 0;
  }
  // An underrun: wait for a full cushion.
  // @ref LLP 0026#ios-injector-and-ring — a file keeps its position, a live microphone does not
  if (avail < need) {
    r->priming = 1;
    r->pinned =
        atomic_load_explicit(&h->sourceKind, memory_order_acquire) == SIMMIC_SOURCE_FILE;
    silence(out, frames);
    return;
  }

  const int16_t *s = SimMicRingSamples(h);
  for (uint32_t i = 0; i < frames; i++) {
    double pos = r->frac + (double)i * step;
    uint64_t f = (uint64_t)pos;
    float t = (float)(pos - (double)f);
    float a = ring_mono(s, r->read + f), b = ring_mono(s, r->read + f + 1);
    out[i] = a + (b - a) * t;
  }
  // Seqlock check: if the writer started a new stream or came close enough to
  // overwrite what was just read, drop the block.
  atomic_thread_fence(memory_order_acq_rel);
  uint64_t w2 = atomic_load_explicit(&h->writeFrame, memory_order_acquire);
  uint32_t gen2 = atomic_load_explicit(&h->streamGen, memory_order_acquire);
  if (gen2 != gen || w2 < r->read || w2 - r->read > SAFE_SPAN) {
    r->synced = 0;
    silence(out, frames);
    return;
  }
  double end = r->frac + (double)frames * step;
  uint64_t used = (uint64_t)end;
  r->frac = end - (double)used;
  r->read += used;
}

// No allocation, locks, logging, or I/O.
void simmic_source_read(SimMicReader *r, float *out, uint32_t frames, double rate) {
  if (frames == 0) return;
  if (!isfinite(rate) || rate <= 0.0) {
    silence(out, frames);
    return;
  }
#if SIMMIC_DIAGNOSTICS
  if (g_tone) {
    double step = 2.0 * M_PI * g_tone_hz / rate;
    if (!isfinite(step)) {
      silence(out, frames);
      return;
    }
    for (uint32_t i = 0; i < frames; i++) {
      out[i] = (float)(0.5 * sin(r->phase));
      r->phase = fmod(r->phase + step, 2.0 * M_PI);
    }
    return;
  }
#endif
  if (atomic_exchange_explicit(&r->resync, 0, memory_order_relaxed)) {
    r->synced = 0;
    r->pinned = 0;
    r->rejoin = 1;
  }
  uint32_t slot;
  SimMicRingHeader *h = reader_enter(&slot);
  read_ring(r, h, out, frames, rate);
  reader_exit(slot);
}

#pragma mark - Start

void simmic_source_init(void) {
  mach_timebase_info(&g_tb);
  const char *name = getenv("SIMMIC_SHM_NAME");
  if (name == NULL || *name == 0 || strlen(name) >= sizeof(g_name)) name = DEFAULT_SHM_NAME;
  strlcpy(g_name, name, sizeof(g_name));
  simmic_log("source: ring %s", g_name);
#if SIMMIC_DIAGNOSTICS
  // The release build has no tone: the ring is the only source, so an app
  // never gets audio that serve-sim did not select (simmic-main.c).
  const char *src = getenv("SIMMIC_SOURCE");
  const char *hz = getenv("SIMMIC_TONE_HZ");
  if (hz) {
    double parsed = atof(hz);
    if (isfinite(parsed) && parsed > 0.0) g_tone_hz = parsed;
  }
  g_tone = src && strcmp(src, "tone") == 0;
  if (g_tone) simmic_log("source: tone %.0f Hz in place of the ring", g_tone_hz);
#endif

  // The timer also runs in a diagnostic build's tone mode: it reports hook
  // health through the ring.
  dispatch_queue_attr_t attr =
      dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_UTILITY, 0);
  dispatch_queue_t q = dispatch_queue_create("dev.expo.serve-sim.mic.timer", attr);
  if (q == NULL) return;
  g_timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, q);
  if (g_timer == NULL) return;
  dispatch_source_set_event_handler_f(g_timer, tick);
  dispatch_source_set_timer(g_timer, dispatch_time(DISPATCH_TIME_NOW, 0), TICK_NS,
                            50ull * NSEC_PER_MSEC);
  dispatch_resume(g_timer);
}

// Audio source and hook health.
//
// Default source: the shared ring that SimMicHelper writes
// (include/ServeSimMicRing.h). This process only opens it (SimMicHelper
// creates and unlinks it), keeps its own read position, mixes to mono, and
// resamples to the device rate with linear interpolation. It emits exact
// silence when there is no ring, the helper is inactive or stale, or the
// reader has no data yet.
//
// The ring has no shared read position, so SimMicHelper cannot pace its
// writes by a reader. After a resync the reader waits until PREROLL_FRAMES
// are buffered and then keeps that much in hand: writes may arrive in chunks
// of up to about 39 ms without an underrun. An underrun gives one block of
// silence and waits again.
//
// SIMMIC_SOURCE=tone gives a built-in sine (SIMMIC_TONE_HZ, default 440).
//
// A 250 ms timer on a utility queue (never the audio thread) opens the ring,
// opens it again when the helper is replaced, and mirrors this process's hook
// health into the ring header.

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
#define OVERRUN_MARGIN 1024u
#define PREROLL_FRAMES 2400u                       // 50 ms at 48 kHz

#pragma mark - Hook health

// This process's health. Hooks update it with atomics only (they can run on
// the audio thread); the timer mirrors the counters into the ring.
static _Atomic uint32_t g_health;
static _Atomic uint32_t g_fake_reads;
static _Atomic uint32_t g_wraps;

// The mapped ring, NULL when there is none. Written by the timer only.
static _Atomic(SimMicRingHeader *) g_ring;

void simmic_health_set(uint32_t flags) {
  atomic_fetch_or_explicit(&g_health, flags, memory_order_relaxed);
  SimMicRingHeader *h = atomic_load_explicit(&g_ring, memory_order_acquire);
  if (h) atomic_fetch_or_explicit(&h->hookFlags, flags, memory_order_relaxed);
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

#pragma mark - Ring mapping (timer queue only)

static char g_name[64];
static SimMicRingHeader *g_retired;  // swapped out last tick; unmapped this tick
static uint32_t g_flushed_reads, g_flushed_wraps;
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

static int writer_stale(const SimMicRingHeader *h, uint64_t now, uint64_t limit) {
  uint64_t last = atomic_load_explicit(&h->lastWriteNs, memory_order_acquire);
  return last == 0 || (now > last && now - last > limit);
}

static void attach_health(SimMicRingHeader *h) {
  atomic_fetch_or_explicit(&h->hookFlags, atomic_load(&g_health), memory_order_relaxed);
  atomic_fetch_add_explicit(&h->hookAppCount, 1, memory_order_relaxed);
  atomic_store_explicit(&h->lastHookPid, (uint32_t)getpid(), memory_order_relaxed);
  g_flushed_reads = 0;
  g_flushed_wraps = 0;
}

static void sync_health(SimMicRingHeader *h) {
  if (h == NULL) return;
  atomic_fetch_or_explicit(&h->hookFlags, atomic_load(&g_health), memory_order_relaxed);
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

static void tick(void *ctx) {
  (void)ctx;
  // An audio callback that loaded the old pointer finished long before this
  // tick, 250 ms later.
  if (g_retired) {
    munmap(g_retired, SIMMIC_SHM_SIZE);
    g_retired = NULL;
  }
  SimMicRingHeader *cur = atomic_load_explicit(&g_ring, memory_order_acquire);
  uint64_t now = now_ns();
  int lost = cur == NULL || !SimMicRingHeaderValid(cur) || !owner_alive(cur);
  int stale = 0;
  if (!lost && writer_stale(cur, now, REOPEN_STALE_NS) && now - g_stale_check_ns > REOPEN_STALE_NS) {
    stale = 1;  // the helper is alive but silent: maybe a new helper made a new ring
    g_stale_check_ns = now;
  }
  if (lost || stale) {
    SimMicRingHeader *next = map_ring();
    // The same owner and no write since: the same object (a killed helper
    // leaves its ring behind until the next helper replaces it). Keep the old
    // mapping.
    if (next && cur && SimMicRingHeaderValid(cur) && next->ownerPid == cur->ownerPid &&
        atomic_load(&next->lastWriteNs) == atomic_load(&cur->lastWriteNs)) {
      munmap(next, SIMMIC_SHM_SIZE);
      next = NULL;
    }
    if (next) {
      atomic_store_explicit(&g_ring, next, memory_order_release);
      g_retired = cur;
      attach_health(next);
      simmic_log("source: ring %s mapped, owner %u", g_name, next->ownerPid);
    }
  }
  sync_health(atomic_load_explicit(&g_ring, memory_order_acquire));
}

#pragma mark - Reader (audio thread only)

static int g_tone;
static double g_tone_hz = 440.0;
static double g_phase;
static double g_frac;     // fractional read position for resampling
static uint64_t g_read;   // this process's read position, in ring frames
static int g_synced;      // g_read belongs to the ring, owner, and stream below
static int g_priming;     // waiting for PREROLL_FRAMES
static const SimMicRingHeader *g_rt_ring;  // compared, never dereferenced
static uint32_t g_rt_owner, g_rt_gen;
static _Atomic int g_resync;

void simmic_source_input_started(void) {
  atomic_store_explicit(&g_resync, 1, memory_order_relaxed);
}

static inline float ring_mono(const int16_t *s, uint64_t frame) {
  const int16_t *p = s + (frame % SIMMIC_CAPACITY_FRAMES) * SIMMIC_CHANNELS;
  return ((float)p[0] + (float)p[1]) * (0.5f / 32768.0f);
}

static void silence(float *out, uint32_t frames) { memset(out, 0, frames * sizeof(float)); }

// No allocation, locks, logging, or I/O.
void simmic_source_read(float *out, uint32_t frames, double rate) {
  if (g_tone) {
    double step = 2.0 * M_PI * g_tone_hz / rate;
    for (uint32_t i = 0; i < frames; i++) {
      out[i] = (float)(0.5 * sin(g_phase));
      g_phase += step;
      if (g_phase > 2.0 * M_PI) g_phase -= 2.0 * M_PI;
    }
    return;
  }
  if (atomic_exchange_explicit(&g_resync, 0, memory_order_relaxed)) g_synced = 0;
  SimMicRingHeader *h = atomic_load_explicit(&g_ring, memory_order_acquire);
  if (h == NULL || !SimMicRingHeaderValid(h) || rate <= 0) {
    g_synced = 0;
    silence(out, frames);
    return;
  }
  uint32_t owner = h->ownerPid;
  uint32_t gen = atomic_load_explicit(&h->streamGen, memory_order_acquire);
  if (h != g_rt_ring || owner != g_rt_owner || gen != g_rt_gen) g_synced = 0;
  if (!atomic_load_explicit(&h->active, memory_order_acquire) ||
      writer_stale(h, now_ns(), SIMMIC_STALE_NS)) {
    g_synced = 0;
    silence(out, frames);
    return;
  }
  uint64_t w = atomic_load_explicit(&h->writeFrame, memory_order_acquire);
  // A live mic does not replay old sound, and a slow reader must not read
  // samples the writer has overwritten: start again at the newest frame.
  if (!g_synced || w < g_read || w - g_read > SIMMIC_CAPACITY_FRAMES - OVERRUN_MARGIN) {
    g_read = w;
    g_frac = 0;
    g_synced = 1;
    g_priming = 1;
    g_rt_ring = h;
    g_rt_owner = owner;
    g_rt_gen = gen;
  }
  uint64_t avail = w - g_read;
  if (g_priming) {
    if (avail < PREROLL_FRAMES) {
      silence(out, frames);
      return;
    }
    g_read = w - PREROLL_FRAMES;
    g_frac = 0;
    g_priming = 0;
    avail = PREROLL_FRAMES;
  }
  double step = (double)SIMMIC_SAMPLE_RATE / rate;  // ring frames per output frame
  // Linear interpolation reads frame floor(pos) and the one after it.
  uint64_t need = frames ? (uint64_t)(g_frac + (double)(frames - 1) * step) + 2 : 0;
  if (avail < need) {  // underrun: keep the data, wait for a full cushion
    g_priming = 1;
    silence(out, frames);
    return;
  }
  const int16_t *s = SimMicRingSamples(h);
  double pos = g_frac;
  for (uint32_t i = 0; i < frames; i++) {
    uint64_t f = (uint64_t)pos;
    float t = (float)(pos - (double)f);
    float a = ring_mono(s, g_read + f), b = ring_mono(s, g_read + f + 1);
    out[i] = a + (b - a) * t;
    pos += step;
  }
  uint64_t used = (uint64_t)pos;
  g_frac = pos - (double)used;
  g_read += used;
}

#pragma mark - Start

void simmic_source_init(void) {
  mach_timebase_info(&g_tb);
  const char *src = getenv("SIMMIC_SOURCE");
  const char *hz = getenv("SIMMIC_TONE_HZ");
  if (hz && atof(hz) > 0) g_tone_hz = atof(hz);
  g_tone = src && strcmp(src, "tone") == 0;
  const char *name = getenv("SIMMIC_SHM_NAME");
  if (name == NULL || *name == 0 || strlen(name) >= sizeof(g_name)) name = DEFAULT_SHM_NAME;
  strlcpy(g_name, name, sizeof(g_name));
  if (g_tone) {
    simmic_log("source: tone %.0f Hz", g_tone_hz);
  } else {
    simmic_log("source: ring %s", g_name);
  }

  // The timer runs in tone mode too: it reports hook health through the ring.
  g_timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0,
                                   dispatch_get_global_queue(QOS_CLASS_UTILITY, 0));
  if (g_timer == NULL) return;
  dispatch_source_set_event_handler_f(g_timer, tick);
  dispatch_source_set_timer(g_timer, dispatch_time(DISPATCH_TIME_NOW, 0), TICK_NS,
                            50ull * NSEC_PER_MSEC);
  dispatch_resume(g_timer);
}

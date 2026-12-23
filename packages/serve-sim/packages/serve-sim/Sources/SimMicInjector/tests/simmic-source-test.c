// Host tests for simmic-source.c: the ring reader (read_ring) and the timer
// that finds a replaced ring (tick_at). The dylib ships for the Simulator, but
// this code is the same on the host. tests/run.sh compiles and runs it.
//
// Each scenario runs in its own process: the code under test keeps its state
// in statics.

#include "simmic-source.c"

#include <stdio.h>

void simmic_log(const char *fmt, ...) { (void)fmt; }

static int g_failed;
#define CHECK(cond, ...)                                  \
  do {                                                    \
    if (!(cond)) {                                        \
      fprintf(stderr, "FAIL %s:%d: ", __FILE__, __LINE__); \
      fprintf(stderr, __VA_ARGS__);                       \
      fputc('\n', stderr);                                \
      g_failed = 1;                                       \
    }                                                     \
  } while (0)

#pragma mark - A writer that publishes like SimMicHelper's file worker

static void init_header(SimMicRingHeader *h, uint32_t owner) {
  h->version = SIMMIC_RING_VERSION;
  h->sampleRate = SIMMIC_SAMPLE_RATE;
  h->channels = SIMMIC_CHANNELS;
  h->capacityFrames = SIMMIC_CAPACITY_FRAMES;
  h->ownerPid = owner;
  atomic_store(&h->streamGen, 1u);
  atomic_store(&h->startFrame, SIMMIC_NO_START_FRAME);
  atomic_store(&h->magic, SIMMIC_RING_MAGIC);
}

// A ring in process memory. mmap gives the page alignment of the real one.
static SimMicRingHeader *new_ring(void) {
  void *mem = mmap(NULL, SIMMIC_SHM_SIZE, PROT_READ | PROT_WRITE, MAP_ANON | MAP_PRIVATE, -1, 0);
  if (mem == MAP_FAILED) {
    perror("mmap");
    exit(2);
  }
  init_header(mem, (uint32_t)getpid());
  return mem;
}

// Clip frame `i` has this value in both channels, so a test can tell which
// frame a sample came from. It is never 0, and read_ring returns it exactly at
// 48 kHz.
static int16_t clip_sample(uint32_t i) { return (int16_t)(1000u + i); }
static float clip_value(uint32_t i) { return (float)clip_sample(i) / 32768.0f; }

static void write_frames(SimMicRingHeader *h, uint32_t first, uint32_t count, int zeros) {
  int16_t *s = SimMicRingSamples(h);
  uint32_t done = 0;
  while (done < count) {
    uint32_t n = count - done < SIMMIC_CHUNK_FRAMES ? count - done : SIMMIC_CHUNK_FRAMES;
    uint64_t w = atomic_load(&h->writeFrame);
    for (uint32_t i = 0; i < n; i++) {
      int16_t v = zeros ? 0 : clip_sample(first + done + i);
      uint64_t pos = (w + i) % SIMMIC_CAPACITY_FRAMES;
      s[pos * 2] = v;
      s[pos * 2 + 1] = v;
    }
    atomic_store(&h->writeFrame, w + n);
    atomic_store(&h->lastWriteNs, now_ns());
    atomic_store(&h->active, 1u);
    done += n;
  }
}

// An armed file starts to play: the boundary first, then the frames.
static void start_clip(SimMicRingHeader *h) {
  atomic_store(&h->sourceKind, SIMMIC_SOURCE_FILE);
  atomic_store(&h->startFrame, atomic_load(&h->writeFrame));
  atomic_fetch_add(&h->streamGen, 1u);
}

static void write_clip(SimMicRingHeader *h, uint32_t first, uint32_t count) {
  write_frames(h, first, count, 0);
}

static void write_eof_pad(SimMicRingHeader *h) { write_frames(h, 0, SIMMIC_EOF_PAD_FRAMES, 1); }

// An earlier recording left sound in the ring; the file is armed again.
static SimMicRingHeader *armed_ring(void) {
  SimMicRingHeader *h = new_ring();
  atomic_store(&h->sourceKind, SIMMIC_SOURCE_FILE);
  write_clip(h, 20000, 5000);
  atomic_store(&h->active, 0u);
  return h;
}

#pragma mark - Reader

#define MAX_CALLBACKS 24
#define MAX_OUT (MAX_CALLBACKS * 4096u)
static float g_out[MAX_OUT];
static uint32_t g_out_frames;

static void callbacks_at(SimMicReader *r, SimMicRingHeader *h, uint32_t frames, int count,
                         double rate) {
  for (int i = 0; i < count && g_out_frames + frames <= MAX_OUT; i++) {
    read_ring(r, h, g_out + g_out_frames, frames, rate);
    g_out_frames += frames;
  }
}

static void callbacks(SimMicReader *r, SimMicRingHeader *h, uint32_t frames, int count) {
  callbacks_at(r, h, frames, count, 48000.0);
}

static int all_silent(const float *out, uint32_t frames) {
  for (uint32_t i = 0; i < frames; i++) {
    if (out[i] != 0.0f) return 0;
  }
  return 1;
}

// The output from `from` on must be the whole clip from frame 0, then silence.
static void check_whole_clip(uint32_t from, uint32_t clip_frames, const char *what) {
  uint32_t bad = UINT32_MAX;
  for (uint32_t i = 0; i < clip_frames && from + i < g_out_frames; i++) {
    if (g_out[from + i] != clip_value(i)) {
      bad = i;
      break;
    }
  }
  CHECK(from + clip_frames <= g_out_frames, "%s: the output is too short for the clip", what);
  CHECK(bad == UINT32_MAX, "%s: output frame %u is %f, not clip frame %u (%f)", what, from + bad,
        (double)g_out[from + (bad == UINT32_MAX ? 0 : bad)], bad == UINT32_MAX ? 0 : bad,
        (double)clip_value(bad == UINT32_MAX ? 0 : bad));
  uint32_t rest = from + clip_frames;
  CHECK(rest > g_out_frames || all_silent(g_out + rest, g_out_frames - rest),
        "%s: sound after the end of the clip", what);
}

// The P1 case. A non-looping clip of 75-80 ms: the helper's 60 ms burst, the
// short paced rest, and the EOF zero pad can all be in the ring before the
// recording's next callback. The recording must get the clip from frame 0.
static void short_clip(uint32_t clip_ms, uint32_t frames) {
  uint32_t clip = clip_ms * SIMMIC_SAMPLE_RATE / 1000u;
  SimMicRingHeader *h = armed_ring();
  SimMicReader r = {0};
  callbacks(&r, h, frames, 1);  // this pull wakes the armed file
  CHECK(all_silent(g_out, frames), "an armed file gives silence");
  CHECK(atomic_load(&h->lastReadNs) != 0, "the pull publishes lastReadNs");

  start_clip(h);
  write_clip(h, 0, clip);
  write_eof_pad(h);
  callbacks(&r, h, frames, MAX_CALLBACKS - 1);
  check_whole_clip(frames, clip, "clip and pad before the next callback");
}

// The same clip, but the next callback comes while the helper has published
// only the burst and one paced chunk. For 2048 frames that is less than one
// callback plus the cushion: the reader waits, and still starts at frame 0.
static void short_clip_in_two_parts(uint32_t clip_ms, uint32_t frames) {
  uint32_t clip = clip_ms * SIMMIC_SAMPLE_RATE / 1000u;
  uint32_t part = SIMMIC_PLAY_BURST_FRAMES + SIMMIC_CHUNK_FRAMES;
  SimMicRingHeader *h = armed_ring();
  SimMicReader r = {0};
  callbacks(&r, h, frames, 1);

  start_clip(h);
  write_clip(h, 0, part);
  callbacks(&r, h, frames, 1);
  write_clip(h, part, clip - part);
  write_eof_pad(h);
  callbacks(&r, h, frames, MAX_CALLBACKS - 2);

  uint32_t from = frames;  // the first callback after the start, when it had enough frames
  if (all_silent(g_out + frames, frames)) from = 2 * frames;
  check_whole_clip(from, clip, "clip in two parts");
}

// The largest distance that the writer's rules allow for a clip that started
// 200 ms ago: 200 ms of paced frames, the burst with its overshoot, the pacing
// lead, and the pad. It is exactly the window, so the reader starts at frame 0.
static void window_covers_writer(uint32_t frames) {
  uint32_t clip = FILE_START_AGE_FRAMES + SIMMIC_PLAY_BURST_FRAMES + 2u * SIMMIC_CHUNK_FRAMES;
  CHECK(clip + SIMMIC_EOF_PAD_FRAMES == FILE_START_CATCHUP_FRAMES, "the test matches the window");
  SimMicRingHeader *h = new_ring();
  SimMicReader r = {0};
  start_clip(h);
  write_clip(h, 0, clip);
  write_eof_pad(h);
  callbacks(&r, h, frames, MAX_CALLBACKS);
  check_whole_clip(0, clip, "a clip at the edge of the window");
}

// A file that has played for longer than the window is a live microphone to a
// new reader: it gets only frames that were written after it joined.
static void late_reader_joins_live(uint32_t frames) {
  uint32_t played = FILE_START_CATCHUP_FRAMES + 1u;
  SimMicRingHeader *h = new_ring();
  SimMicReader r = {0};
  start_clip(h);
  write_clip(h, 0, played);
  callbacks(&r, h, frames, 1);
  CHECK(all_silent(g_out, frames), "a late reader does not replay old frames");
  // One callback (with its 2 frames of lookahead) plus the cushion: the
  // reader then plays exactly from the frame it joined at.
  write_clip(h, played, frames + 2u + CUSHION_FRAMES);
  callbacks(&r, h, frames, 1);
  CHECK(g_out[frames] == clip_value(played), "a late reader starts at the frame it joined at (%f)",
        (double)g_out[frames]);
}

// A recording reads the start of a file, stops (AudioDeviceStop resyncs its
// reader), and starts again while the same stream still plays. It must not
// get the file from frame 0 again: it joins at the writer, like a late reader.
static void restart_same_stream_joins_live(uint32_t frames) {
  SimMicRingHeader *h = new_ring();
  atomic_store(&g_ring, h);
  SimMicReader r = {0};
  start_clip(h);
  uint32_t played = 4u * frames + CUSHION_FRAMES;
  write_clip(h, 0, played);
  simmic_source_read(&r, g_out, frames, 48000.0);
  CHECK(g_out[0] == clip_value(0), "the first recording starts at clip frame 0 (%f)",
        (double)g_out[0]);
  g_out_frames = frames;

  simmic_reader_resync(&r);
  simmic_source_read(&r, g_out + g_out_frames, frames, 48000.0);
  CHECK(all_silent(g_out + g_out_frames, frames), "a restarted reader does not replay old frames");
  g_out_frames += frames;
  write_clip(h, played, frames + 2u + CUSHION_FRAMES);
  simmic_source_read(&r, g_out + g_out_frames, frames, 48000.0);
  CHECK(g_out[g_out_frames] == clip_value(played),
        "a restarted reader starts at the frame it joined at (%f, not %f)",
        (double)g_out[g_out_frames], (double)clip_value(played));
  atomic_store(&g_ring, (SimMicRingHeader *)NULL);
}

// The file resumes after a pause (a new stream): a reader that a resync
// stopped catches up from the new startFrame, as before.
static void restart_new_stream_catches_up(uint32_t frames) {
  SimMicRingHeader *h = new_ring();
  atomic_store(&g_ring, h);
  SimMicReader r = {0};
  start_clip(h);
  write_clip(h, 0, 4u * frames + CUSHION_FRAMES);
  simmic_source_read(&r, g_out, frames, 48000.0);

  simmic_reader_resync(&r);
  start_clip(h);
  write_clip(h, 0, 2u * frames + CUSHION_FRAMES);
  simmic_source_read(&r, g_out, frames, 48000.0);
  CHECK(g_out[0] == clip_value(0), "a resumed file starts at its startFrame (%f)",
        (double)g_out[0]);
  atomic_store(&g_ring, (SimMicRingHeader *)NULL);
}

// Reads callback `c` of a playing clip, then writes the frames due by its end. For the last
// `late` callbacks of each `period` the writer writes nothing, then catches up in one go.
static void late_callback(SimMicReader *r, SimMicRingHeader *h, uint32_t frames, double rate,
                          uint32_t c, uint32_t late, uint32_t period, uint32_t *written) {
  callbacks_at(r, h, frames, 1, rate);
  if (c % period >= period - late) return;
  uint32_t due =
      SIMMIC_PLAY_BURST_FRAMES + (uint32_t)((double)(c + 1u) * frames * SIMMIC_SAMPLE_RATE / rate);
  write_clip(h, *written, due - *written);
  *written = due;
}

// Late enough that the reader runs out of frames and starts to wait.
static uint32_t late_callbacks(uint32_t frames) { return CUSHION_FRAMES / frames + 2u; }

// The writer is late twice. With the silence taken out, the recording must be the clip with no
// frame lost or repeated, and the delay from the first underrun must cover the second one.
static void late_writes_keep_file(uint32_t frames, uint32_t rate) {
  uint32_t late = late_callbacks(frames), period = late + 4u;
  double step = (double)SIMMIC_SAMPLE_RATE / rate;
  SimMicRingHeader *h = new_ring();
  SimMicReader r = {0};
  start_clip(h);
  uint32_t written = SIMMIC_PLAY_BURST_FRAMES;
  write_clip(h, 0, written);
  uint32_t silent[2] = {0, 0};
  for (uint32_t c = 0; c < 2u * period + 1u; c++) {
    late_callback(&r, h, frames, rate, c, late, period, &written);
    // The reader waits before its first frame when the burst is shorter than its cushion.
    if (c >= 2u && all_silent(g_out + g_out_frames - frames, frames)) silent[c > period]++;
  }
  write_eof_pad(h);
  callbacks_at(&r, h, frames, MAX_CALLBACKS, rate);

  CHECK(silent[0] > 0, "the first late write makes an underrun");
  CHECK(silent[1] == 0, "the second late write adds %u silent callbacks", silent[1]);
  uint32_t n = 0;  // output frames with sound; frame n is at clip position n * step
  for (uint32_t i = 0; i < g_out_frames && n * step <= written - 1u; i++) {
    if (g_out[i] == 0.0f) continue;
    double want = 1000.0 + n * step, got = (double)g_out[i] * 32768.0;
    if (want > INT16_MAX) want -= 65536.0;  // clip_sample wraps
    if (fabs(got - want) > 0.05) {
      CHECK(0, "output frame %u is %.2f, not %.2f (sound frame %u)", i, got, want, n);
      return;
    }
    n++;
  }
  CHECK(n * step > written - 1u, "the recording ends at clip frame %.0f of %u", n * step, written);
}

// After an underrun a live microphone goes on near the newest frame, so its delay does not grow.
static void late_writes_stream_joins_live(uint32_t frames) {
  uint32_t late = late_callbacks(frames), period = late + 4u;
  SimMicRingHeader *h = new_ring();
  SimMicReader r = {0};
  start_clip(h);
  atomic_store(&h->sourceKind, SIMMIC_SOURCE_STREAM);
  uint32_t written = 0;
  callbacks(&r, h, frames, 1);  // joins the stream at frame 0
  for (uint32_t c = 0; c <= period; c++) {
    late_callback(&r, h, frames, 48000.0, c, late, period, &written);
  }
  CHECK(all_silent(g_out + g_out_frames - frames, frames), "the late write makes an underrun");
  callbacks(&r, h, frames, 1);
  uint32_t newest = written - (frames + 2u + CUSHION_FRAMES);
  CHECK(g_out[g_out_frames - frames] == clip_value(newest),
        "the stream goes on at %f, not at frame %u (%f)", (double)g_out[g_out_frames - frames],
        newest, (double)clip_value(newest));
}

#pragma mark - Timer

static SimMicRingHeader *create_shm(uint32_t owner) {
  int fd = shm_open(g_name, O_CREAT | O_EXCL | O_RDWR, SIMMIC_SHM_MODE);
  if (fd < 0 || ftruncate(fd, (off_t)SIMMIC_SHM_SIZE) != 0) {
    perror("shm_open");
    exit(2);
  }
  void *mem = mmap(NULL, SIMMIC_SHM_SIZE, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  close(fd);
  if (mem == MAP_FAILED) {
    perror("mmap");
    exit(2);
  }
  init_header(mem, owner);
  return mem;
}

static void unlink_shm(void) { shm_unlink(g_name); }

static uint32_t attached_owner(void) {
  SimMicRingHeader *cur = atomic_load(&g_ring);
  return cur ? cur->ownerPid : 0;
}

// Both PIDs are alive for the whole test, like an old helper that is still
// running (or not reaped) next to its replacement.
#define OLD_HELPER ((uint32_t)getppid())
#define NEW_HELPER ((uint32_t)getpid())

static uint64_t timer_setup(void) {
  mach_timebase_info(&g_tb);
  snprintf(g_name, sizeof(g_name), "/simmic-test-%d", (int)getpid());
  shm_unlink(g_name);
  atexit(unlink_shm);
  return now_ns();
}

static uint64_t attach_old_ring(SimMicRingHeader **old) {
  uint64_t t = timer_setup();
  *old = create_shm(OLD_HELPER);
  tick_at(t);
  CHECK(attached_owner() == OLD_HELPER, "the first tick maps the ring");
  t += TICK_NS;
  tick_at(t);  // the swap from no ring drains
  CHECK(!g_draining, "the first swap drains in one tick");
  return t;
}

static void replace_ring(void) {
  CHECK(shm_unlink(g_name) == 0, "unlink the old ring");
  create_shm(NEW_HELPER);
}

// The regression. An idle helper (`active` is 0) is replaced, and its PID
// stays alive. Nothing in the old mapping changes, so only the identity check
// can find the new ring. It must run while idle, and not on every tick.
static void idle_ring_replaced(void) {
  SimMicRingHeader *old;
  uint64_t t0 = attach_old_ring(&old);
  replace_ring();
  tick_at(t0 + 1000ull * NSEC_PER_MSEC);
  tick_at(t0 + IDLE_CHECK_NS - TICK_NS);
  CHECK(attached_owner() == OLD_HELPER, "no identity check before the idle interval");
  tick_at(t0 + IDLE_CHECK_NS + TICK_NS);
  CHECK(attached_owner() == NEW_HELPER, "an idle app moves to the new ring (owner %u)",
        attached_owner());
  CHECK(atomic_load(&atomic_load(&g_ring)->hookAppCount) == 1, "the app reports to the new ring");
  tick_at(t0 + IDLE_CHECK_NS + 2 * TICK_NS);
  CHECK(!g_draining && g_retired == NULL, "the old mapping is unmapped");
}

// A replacement helper can have the same PID as the old one (PID reuse, or
// the same process opening a new ring). Only lastWriteNs then tells the two
// rings apart; a check that compares ownerPid alone keeps the old ring.
static void idle_ring_replaced_same_pid(void) {
  SimMicRingHeader *old;
  uint64_t t0 = attach_old_ring(&old);
  atomic_store(&old->lastWriteNs, t0 - 3000ull * NSEC_PER_MSEC);
  SimMicRingHeader *mapped = atomic_load(&g_ring);
  CHECK(shm_unlink(g_name) == 0, "unlink the old ring");
  SimMicRingHeader *fresh = create_shm(OLD_HELPER);
  atomic_store(&fresh->lastWriteNs, t0 - 1000ull * NSEC_PER_MSEC);
  tick_at(t0 + IDLE_CHECK_NS + TICK_NS);
  CHECK(atomic_load(&g_ring) != mapped, "an idle app moves to a new ring with the same owner PID");
  CHECK(atomic_load(&fresh->hookAppCount) == 1, "the app reports to the new ring");
}

// The identity check on a ring that was not replaced keeps the mapping.
static void idle_ring_kept(void) {
  SimMicRingHeader *old;
  uint64_t t0 = attach_old_ring(&old);
  SimMicRingHeader *mapped = atomic_load(&g_ring);
  tick_at(t0 + IDLE_CHECK_NS + TICK_NS);
  tick_at(t0 + 2 * IDLE_CHECK_NS + 2 * TICK_NS);
  CHECK(atomic_load(&g_ring) == mapped, "the same ring keeps its mapping");
  CHECK(!g_draining, "no swap");
}

// A helper that stops stores 0 in `magic`. The app must then find the new
// ring on the next tick, with no wait for the idle interval, and must give
// silence from the old one.
static void zeroed_magic_is_lost(void) {
  SimMicRingHeader *old;
  uint64_t t0 = attach_old_ring(&old);
  atomic_store(&old->magic, 0u);
  SimMicReader r = {0};
  float out[512];
  for (int i = 0; i < 512; i++) out[i] = 1.0f;
  read_ring(&r, atomic_load(&g_ring), out, 512, 48000.0);
  CHECK(all_silent(out, 512), "a ring with no magic gives silence");
  replace_ring();
  tick_at(t0 + TICK_NS);
  CHECK(attached_owner() == NEW_HELPER, "a ring with no magic is replaced on the next tick");
}

// The check that was there before: an active helper that stops writing.
static void active_stale_ring_replaced(void) {
  SimMicRingHeader *old;
  uint64_t t0 = attach_old_ring(&old);
  atomic_store(&old->active, 1u);
  atomic_store(&old->lastWriteNs, t0 - 3000ull * NSEC_PER_MSEC);
  replace_ring();
  tick_at(t0 + REOPEN_STALE_NS - TICK_NS);
  CHECK(attached_owner() == OLD_HELPER, "no check before 2 s");
  tick_at(t0 + REOPEN_STALE_NS + TICK_NS);
  CHECK(attached_owner() == NEW_HELPER, "an active, silent ring is replaced after 2 s");
}

#pragma mark - Diagnostic source

// SIMMIC_SOURCE=tone must give sound only in a diagnostic build. The release
// build has no ring here, so it must give exact silence.
static void tone_env(void) {
  setenv("SIMMIC_SOURCE", "tone", 1);
  setenv("SIMMIC_SHM_NAME", "/simmic-test-none", 1);
  simmic_source_init();
  SimMicReader r = {0};
  float out[512];
  for (int i = 0; i < 512; i++) out[i] = 1.0f;
  simmic_source_read(&r, out, 512, 48000.0);
#if SIMMIC_DIAGNOSTICS
  CHECK(!all_silent(out, 512), "a diagnostic build has the tone");
#else
  CHECK(all_silent(out, 512), "the release build ignores SIMMIC_SOURCE=tone");
#endif
}

int main(int argc, char **argv) {
  if (argc < 2) return 2;
  const char *name = argv[1];
  uint32_t a = argc > 2 ? (uint32_t)atoi(argv[2]) : 0;
  uint32_t b = argc > 3 ? (uint32_t)atoi(argv[3]) : 0;
  mach_timebase_info(&g_tb);
  if (strcmp(name, "short-clip") == 0) {
    short_clip(a, b);
  } else if (strcmp(name, "short-clip-two-parts") == 0) {
    short_clip_in_two_parts(a, b);
  } else if (strcmp(name, "window-covers-writer") == 0) {
    window_covers_writer(a);
  } else if (strcmp(name, "late-reader-joins-live") == 0) {
    late_reader_joins_live(a);
  } else if (strcmp(name, "restart-same-stream-joins-live") == 0) {
    restart_same_stream_joins_live(a);
  } else if (strcmp(name, "restart-new-stream-catches-up") == 0) {
    restart_new_stream_catches_up(a);
  } else if (strcmp(name, "late-writes-keep-file") == 0) {
    late_writes_keep_file(a, b);
  } else if (strcmp(name, "late-writes-stream-joins-live") == 0) {
    late_writes_stream_joins_live(a);
  } else if (strcmp(name, "idle-ring-replaced") == 0) {
    idle_ring_replaced();
  } else if (strcmp(name, "idle-ring-replaced-same-pid") == 0) {
    idle_ring_replaced_same_pid();
  } else if (strcmp(name, "idle-ring-kept") == 0) {
    idle_ring_kept();
  } else if (strcmp(name, "zeroed-magic-is-lost") == 0) {
    zeroed_magic_is_lost();
  } else if (strcmp(name, "active-stale-ring-replaced") == 0) {
    active_stale_ring_replaced();
  } else if (strcmp(name, "tone-env") == 0) {
    tone_env();
  } else {
    fprintf(stderr, "unknown scenario %s\n", name);
    return 2;
  }
  return g_failed;
}

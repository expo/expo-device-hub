// Test program for src/__tests__/mic-helper.integration.test.ts. It reads a running
// SimMicHelper's ring the way a Simulator app does: it includes the injector's reader
// (SimMicInjector/simmic-source.c, the same code as in the dylib) and calls it at the times
// of an audio IOProc. So a test can check what a recording gets from the real helper and the
// real reader together: a short clip from its first frame, and the last callback of a clip.
//
// Usage: reader-probe <shm name> <frames per callback> <callbacks>
// Output: the mono samples of all callbacks on stdout, as S16 little-endian, at 48 kHz.
//
// Build: xcrun clang -O1 -I <SimMicInjector dir> -o reader-probe reader-probe.c

#include "simmic-source.c"

#include <mach/mach_time.h>
#include <stdio.h>

void simmic_log(const char *fmt, ...) { (void)fmt; }

#define PROBE_RATE 48000.0
#define MAX_FRAMES 8192u

int main(int argc, char **argv) {
  if (argc != 4) {
    fprintf(stderr, "usage: reader-probe <shm name> <frames per callback> <callbacks>\n");
    return 64;
  }
  long frames_arg = strtol(argv[2], NULL, 10);
  long callbacks = strtol(argv[3], NULL, 10);
  if (frames_arg <= 0 || frames_arg > (long)MAX_FRAMES || callbacks <= 0 || callbacks > 1000) {
    fprintf(stderr, "reader-probe: frames or callbacks out of range\n");
    return 64;
  }
  uint32_t frames = (uint32_t)frames_arg;

  setenv("SIMMIC_SHM_NAME", argv[1], 1);
  simmic_source_init();
  // The injector's timer maps the ring, as in an app.
  for (int i = 0; i < 300 && atomic_load(&g_ring) == NULL; i++) usleep(10000);
  if (atomic_load(&g_ring) == NULL) {
    fprintf(stderr, "reader-probe: no ring named %s\n", argv[1]);
    return 1;
  }

  size_t total = (size_t)frames * (size_t)callbacks;
  int16_t *out = calloc(total, sizeof(int16_t));
  float *block = calloc(frames, sizeof(float));
  if (out == NULL || block == NULL) return 1;

  mach_timebase_info_data_t tb;
  mach_timebase_info(&tb);
  uint64_t period_ns = (uint64_t)((double)frames / PROBE_RATE * 1e9);
  uint64_t period_ticks = period_ns * tb.denom / tb.numer;
  uint64_t next = mach_absolute_time();

  SimMicReader reader;
  memset(&reader, 0, sizeof(reader));
  for (long k = 0; k < callbacks; k++) {
    mach_wait_until(next);
    next += period_ticks;
    simmic_source_read(&reader, block, frames, PROBE_RATE);
    for (uint32_t i = 0; i < frames; i++) {
      long v = lrintf(block[i] * 32768.0f);
      if (v > INT16_MAX) v = INT16_MAX;
      if (v < INT16_MIN) v = INT16_MIN;
      out[(size_t)k * frames + i] = (int16_t)v;
    }
  }

  size_t written = fwrite(out, sizeof(int16_t), total, stdout);
  free(out);
  free(block);
  return written == total ? 0 : 1;
}

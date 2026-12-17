// Internal interface between the SimMicInjector source files.

#pragma once

#include <stdatomic.h>
#include <stdint.h>

#include "include/ServeSimMicRing.h"

// 1 in a diagnostic build only (SIMMIC_DIAGNOSTICS=1 in build.sh). It adds
// SIMMIC_DIRECT and SIMMIC_SOURCE=tone, which start the hooks without the
// loader and give audio without the helper. The release dylib has neither.
#ifndef SIMMIC_DIAGNOSTICS
#define SIMMIC_DIAGNOSTICS 0
#endif

// Logging. Off unless SIMMIC_LOG or SIMMIC_TRACE=1 is set, and only in a
// process where initialize() ran. Never call from the audio thread.
void simmic_log(const char *fmt, ...) __attribute__((format(printf, 1, 2)));

// HAL hooks (simmic-hal.c). Turns faking on; the hooks pass through before.
void simmic_hal_start(void);

// Audio source (simmic-source.c).
void simmic_source_init(void);

// One reader per IOProc: its own position in the ring, so two IOProcs (or
// two apps) never take frames from each other. Audio thread only, except
// `resync`.
typedef struct {
  _Atomic int resync;   // set by simmic_reader_resync(): drop old ring data
  int synced;           // `read` belongs to `ring`, `owner`, and `gen`
  int priming;          // waiting until enough frames are buffered
  int pinned;           // keep `read` pinned at `startFrame` when priming finishes (exact frame-0 start)
  int rejoin;           // after a resync: join the same stream at the writer, not at `startFrame`
  uint64_t read;        // next ring frame
  double frac;          // fractional read position for resampling
#if SIMMIC_DIAGNOSTICS
  double phase;         // tone source
#endif
  const void *ring;     // the mapping `read` belongs to; compared, never dereferenced
  uint32_t owner;
  uint32_t gen;
} SimMicReader;

// Fills `frames` mono float samples at `rate`. Real-time safe.
void simmic_source_read(SimMicReader *r, float *out, uint32_t frames, double rate);
// The app turned its input stream on: drop old ring data. Real-time safe.
void simmic_reader_resync(SimMicReader *r);

// Hook health (simmic-source.c). Real-time safe: atomics on process memory
// only. The timer mirrors it into the ring header.
void simmic_health_set(uint32_t flags);
void simmic_health_count_fake_prop_read(void);
void simmic_health_count_ioproc_wrap(void);
uint32_t simmic_get_hook_health(void) __attribute__((visibility("default")));

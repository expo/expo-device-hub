// Internal interface between the SimMicInjector source files.

#pragma once

#include <stdint.h>

#include "include/ServeSimMicRing.h"

// Logging. Off unless SIMMIC_LOG or SIMMIC_TRACE=1 is set, and only in a
// process where initialize() ran. Never call from the audio thread.
int simmic_log_enabled(void);
void simmic_log(const char *fmt, ...) __attribute__((format(printf, 1, 2)));

// HAL hooks (simmic-hal.c). Turns faking on; the hooks pass through before.
void simmic_hal_start(void);

// Audio source (simmic-source.c).
void simmic_source_init(void);
// Fills `frames` mono float samples at `rate`. Real-time safe.
void simmic_source_read(float *out, uint32_t frames, double rate);
// The app turned its input stream on: drop old ring data. Real-time safe.
void simmic_source_input_started(void);

// Hook health (simmic-source.c). Real-time safe: atomics only.
void simmic_health_set(uint32_t flags);
void simmic_health_count_fake_prop_read(void);
void simmic_health_count_ioproc_wrap(void);
uint32_t simmic_get_hook_health(void) __attribute__((visibility("default")));

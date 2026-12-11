#include <dlfcn.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

// Hide the per-device touch capability for a few seconds after its first lookup.
// Setup then falls back to legacy input, as when CoreDeviceService is still
// starting after boot, and the capability becomes available later.
static const char *capability = "$s10CoreDevice29UniversalHIDServiceCapabilityVN";
static struct timespec first_lookup;

static void *late_digitizer(void *handle, const char *name) {
  if (strcmp(name, capability) == 0) {
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    if (first_lookup.tv_sec == 0) {
      first_lookup = now;
      puts("[test] CoreDevice touch capability hidden");
      fflush(stdout);
    }
    if (now.tv_sec - first_lookup.tv_sec < 10) return NULL;
  }
  return dlsym(handle, name);
}

__attribute__((used, section("__DATA,__interpose")))
static const struct { const void *replacement; const void *original; } interpose = {
  (const void *)late_digitizer, (const void *)dlsym,
};

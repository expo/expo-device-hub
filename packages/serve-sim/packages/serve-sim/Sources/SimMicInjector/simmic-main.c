// SimMicInjector: gives microphone input to an app in the iOS Simulator.
//
// It hooks the HAL client functions that the app's in-process media server
// uses for all device I/O (simmic-hal.c) and feeds them audio from the shared
// ring that SimMicHelper writes (simmic-source.c, include/ServeSimMicRing.h).
//
// It is a startup capability, so it links libSystem only and starts from its
// own constructor through serve_sim_startup().
// @ref LLP 0007#startup-capabilities — the loader checks scope and config, then calls initialize().
//
// dyld applies the __interpose hooks in every process that loads this image,
// also when initialize() never runs (daemons, apps out of scope). In those
// processes every hook calls the real function and logs nothing.
//
// Env (applied by the loader from the capability record):
//   SIMMIC_SHM_NAME=<name>      ring name (default /dev.expo.serve-sim.mic).
//   SIMMIC_INPUT=replace|fake   force the strategy (default: from the
//                               Simulator's selected input device). fake
//                               gives way to replace, with a log line, when
//                               the selected input device is a real mic.
//   SIMMIC_LOG=<path>|1         log to a file, or to stderr with 1.
//   SIMMIC_TRACE=1              also log every HAL property call (to stderr
//                               unless SIMMIC_LOG names a file).
//
// Env that only a diagnostic build reads (SIMMIC_DIAGNOSTICS=1 in build.sh).
// Each one goes around a rule that the release dylib must keep, so the
// release build does not compile them:
//   SIMMIC_DIRECT=1             initialize without the loader, so in any
//                               process, whatever the scope and the config.
//   SIMMIC_SOURCE=tone          built-in sine instead of the ring, also when
//                               the helper is absent or the source is silence.
//   SIMMIC_TONE_HZ=<hz>         its frequency (default 440).
// @ref LLP 0026#ios-injector-and-ring — diagnostic overrides are not in the release dylib

#include "simmic.h"

#include <fcntl.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "../ServeSimCapabilityLoader/startup-capability.h"

// Process-wide owner of the hooks. A second copy of this dylib (inserted from
// another path) has its own statics, so the guard lives in the environment.
// The value is a PID, so a child process that inherits it is not blocked.
#define OWNER_ENV "_SIMMIC_INJECTOR_PID"

static int g_log_fd = -1;

void simmic_log(const char *fmt, ...) {
  if (g_log_fd < 0) return;
  char buf[1024];
  int n = snprintf(buf, sizeof(buf), "[simmic %d] ", getpid());
  if (n < 0) return;
  va_list ap;
  va_start(ap, fmt);
  int m = vsnprintf(buf + n, sizeof(buf) - (size_t)n - 1, fmt, ap);
  va_end(ap);
  if (m > 0) n += m;
  if (n > (int)sizeof(buf) - 2) n = (int)sizeof(buf) - 2;
  buf[n++] = '\n';
  (void)write(g_log_fd, buf, (size_t)n);
}

static void open_log(void) {
  const char *log = getenv("SIMMIC_LOG");
  const char *trace = getenv("SIMMIC_TRACE");
  if (log && *log && strcmp(log, "1") != 0 && strcmp(log, "0") != 0) {
    int fd = open(log, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0644);
    if (fd >= 0) g_log_fd = fd;
  } else if ((log && strcmp(log, "1") == 0) || (trace && strcmp(trace, "1") == 0)) {
    g_log_fd = 2;
  }
}

// Returns 1 when this image may own the hooks in this process. Only this
// image's constructors call initialize() (directly, or through the loader's
// serve_sim_startup), and dyld runs initializers one image at a time, so the
// check and the set do not race between copies.
static int claim_process(void) {
  char pid[16];
  snprintf(pid, sizeof(pid), "%d", getpid());
  const char *owner = getenv(OWNER_ENV);
  if (owner && strcmp(owner, pid) == 0) return 0;
  return setenv(OWNER_ENV, pid, 1) == 0;
}

static void initialize(void) {
  static atomic_flag once = ATOMIC_FLAG_INIT;
  if (atomic_flag_test_and_set(&once)) return;  // the loader and a diagnostic SIMMIC_DIRECT both called
  if (!claim_process()) return;                  // another copy owns the hooks
  open_log();
  simmic_log("init");
  simmic_health_set(SIMMIC_HEALTH_INITIALIZED);
  simmic_source_init();
  simmic_hal_start();
}

SERVE_SIM_STARTUP_CAPABILITY(initialize)

#if SIMMIC_DIAGNOSTICS
__attribute__((constructor)) static void direct_init(void) {
  const char *d = getenv("SIMMIC_DIRECT");
  if (d && strcmp(d, "1") == 0) initialize();
}
#endif

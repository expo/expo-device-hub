// Host-compiled tests for the capability loader's parsing. Includes the dylib source
// so the static helpers are reachable; the constructor is a no-op here because
// TMPDIR is not an app container.

#include <dispatch/dispatch.h>
#include <Block.h>
#include <dlfcn.h>

static dispatch_block_t scheduled[128];
static size_t scheduled_count;
static unsigned dlopen_count;

static void test_dispatch_after(dispatch_time_t when, dispatch_queue_t queue, dispatch_block_t block) {
  (void)when;
  (void)queue;
  if (scheduled_count == 128) __builtin_trap();
  scheduled[scheduled_count++] = Block_copy(block);
}

static void *test_dlopen(const char *path, int flags) {
  dlopen_count++;
  return dlopen(path, flags);
}

#define dispatch_after test_dispatch_after
#define dlopen test_dlopen
#include "../serve-sim-capability-loader.c"
#undef dispatch_after
#undef dlopen

static void run_scheduled(void) {
  size_t count = scheduled_count;
  dispatch_block_t ready[128];
  memcpy(ready, scheduled, count * sizeof ready[0]);
  scheduled_count = 0;
  for (size_t i = 0; i < count; i++) {
    ready[i]();
    Block_release(ready[i]);
  }
}

static void free_load(struct Load *load) {
  for (size_t i = 0; i < MAX_CAPABILITIES; i++) {
    free(load->capabilities[i].dylib);
    free(load->capabilities[i].env);
  }
  free(load);
}

#include <errno.h>
#include <pthread.h>
#include <sys/stat.h>

static int failures = 0;

#define CHECK(cond, what)                                                       \
  do {                                                                          \
    if (!(cond)) {                                                              \
      fprintf(stdout, "FAIL %s (%s:%d)\n", (what), __FILE__, __LINE__);         \
      failures++;                                                               \
    }                                                                           \
  } while (0)

#define MAX_TEMPS 16
static char temps[MAX_TEMPS][1024];
static int temp_count = 0;

static char *write_temp(const char *name, const char *contents, size_t len) {
  if (temp_count >= MAX_TEMPS) {
    fprintf(stdout, "FAIL out of temp slots; raise MAX_TEMPS\n");
    abort();
  }
  char *path = temps[temp_count++];
  snprintf(path, sizeof temps[0], "/tmp/serve-sim-capability-loader-test-%d-%s", getpid(), name);
  FILE *file = fopen(path, "w");
  if (file == NULL) abort();
  size_t written = fwrite(contents, 1, len, file);
  if (written != len || fclose(file) != 0) abort();
  return path;
}

static void remove_temps(void) {
  for (int i = 0; i < temp_count; i++) unlink(temps[i]);
}

static void test_read_config(void) {
  char out[64];

  CHECK(read_config("/tmp/serve-sim-does-not-exist", out, sizeof out) == -1,
        "a missing config reports failure");

  const char *body = "a\tb\n";
  CHECK(read_config(write_temp("small", body, strlen(body)), out, sizeof out) == 0,
        "a config that fits reads whole");
  CHECK(strcmp(out, body) == 0, "the contents survive the read");

  char big[128];
  memset(big, 'x', sizeof big);
  CHECK(read_config(write_temp("big", big, sizeof big), out, sizeof out) == 1,
        "a config over the cap reports truncation");

  CHECK(read_config(write_temp("empty", "", 0), out, sizeof out) == 0,
        "an empty config is readable");
  CHECK(out[0] == '\0', "an empty config yields an empty string");
}

static void test_capability_applies(void) {
  const char *user_app = "/devices/UDID/data/Containers/Bundle/Application/ABC/Fixture.app/Fixture";
  const char *apple_app = "/runtimes/iOS.simruntime/Contents/Resources/RuntimeRoot/Applications/MobileSafari.app/MobileSafari";
  char *dylib = NULL;
  char *env = NULL;
  unsigned delay = 0;

  char all_in_user[] = "all\t/opt/probe.dylib\tK=V";
  CHECK(capability_applies(all_in_user, user_app, &dylib, &env, &delay) == 1, "all applies to a user app");
  CHECK(strcmp(dylib, "/opt/probe.dylib") == 0, "the dylib field is returned");
  CHECK(strcmp(env, "K=V") == 0, "the environment field is returned");

  char all_in_apple[] = "all\t/opt/probe.dylib\t";
  CHECK(capability_applies(all_in_apple, apple_app, &dylib, &env, &delay) == 1,
        "all applies to an Apple app too");

  char user_in_user[] = "user\t/opt/probe.dylib\t";
  CHECK(capability_applies(user_in_user, user_app, &dylib, &env, &delay) == 1,
        "user applies to an app the user installed");

  char user_in_apple[] = "user\t/opt/probe.dylib\t";
  CHECK(capability_applies(user_in_apple, apple_app, &dylib, &env, &delay) == 0,
        "user does not apply to an Apple app");

  // A config written by an older serve-sim carried a container path here.
  char stale_container[] = "/data/Containers/Data/Application/ABC\t/opt/probe.dylib\t";
  CHECK(capability_applies(stale_container, user_app, &dylib, &env, &delay) == 0,
        "a container path is not a scope, so nothing loads");

  char blank_scope[] = "\t/opt/probe.dylib\t";
  CHECK(capability_applies(blank_scope, user_app, &dylib, &env, &delay) == 0,
        "a missing scope does not load");

  char relative[] = "all\topt/probe.dylib\t";
  CHECK(capability_applies(relative, user_app, &dylib, &env, &delay) == 0, "a relative dylib path is refused");

  char empty[] = "";
  CHECK(capability_applies(empty, user_app, &dylib, &env, &delay) == 0, "a blank line is skipped");
  char comment[] = "# a note";
  CHECK(capability_applies(comment, user_app, &dylib, &env, &delay) == 0, "a comment is skipped");
  char no_dylib[] = "all\t\t";
  CHECK(capability_applies(no_dylib, user_app, &dylib, &env, &delay) == 0, "a line with no dylib is skipped");
  char truncated[] = "all";
  CHECK(capability_applies(truncated, user_app, &dylib, &env, &delay) == 0,
        "a line with no fields after the scope is skipped");

  char no_env[] = "all\t/opt/probe.dylib";
  CHECK(capability_applies(no_env, user_app, &dylib, &env, &delay) == 1, "the environment field is optional");
  CHECK(env == NULL, "a missing environment field is reported as absent");
  CHECK(delay == 0, "a line with no delay field loads straight away");

  char delayed[] = "all\t/opt/probe.dylib\t\t250";
  CHECK(capability_applies(delayed, user_app, &dylib, &env, &delay) == 1, "a delay is accepted");
  CHECK(delay == 250, "the delay is returned in milliseconds");

  char junk_delay[] = "all\t/opt/probe.dylib\t\tsoon";
  CHECK(capability_applies(junk_delay, user_app, &dylib, &env, &delay) == 1, "a junk delay still loads");
  CHECK(delay == 0, "a delay that does not parse means no delay");

  char negative_delay[] = "all\t/opt/probe.dylib\t\t-5";
  CHECK(capability_applies(negative_delay, user_app, &dylib, &env, &delay) == 1,
        "a negative delay still loads");
  CHECK(delay == 0, "a negative delay means no delay");

  char huge_delay[] = "all\t/opt/probe.dylib\t\t999999999";
  CHECK(capability_applies(huge_delay, user_app, &dylib, &env, &delay) == 1, "a huge delay is bounded");
  CHECK(delay == MAX_LOAD_DELAY_MS, "a delay past the ceiling is clamped");
}

static void test_apply_env(void) {
  char pairs[] = "SERVE_SIM_TEST_A=1;SERVE_SIM_TEST_B=two";
  CHECK(apply_env(pairs) == 0, "well-formed pairs are applied");
  CHECK(getenv("SERVE_SIM_TEST_A") != NULL && strcmp(getenv("SERVE_SIM_TEST_A"), "1") == 0,
        "the first pair reaches the environment");
  CHECK(getenv("SERVE_SIM_TEST_B") != NULL && strcmp(getenv("SERVE_SIM_TEST_B"), "two") == 0,
        "the last pair reaches the environment");

  char messy[] = ";;SERVE_SIM_TEST_C=3;no-equals-sign;";
  CHECK(apply_env(messy) == 0, "empty and malformed pairs are skipped");
  CHECK(getenv("SERVE_SIM_TEST_C") != NULL, "a good pair after a malformed one still applies");
  CHECK(getenv("no-equals-sign") == NULL, "a pair with no '=' sets nothing");

  char with_equals[] = "SERVE_SIM_TEST_D=a=b";
  CHECK(apply_env(with_equals) == 0, "a value containing '=' is allowed");
  CHECK(getenv("SERVE_SIM_TEST_D") != NULL && strcmp(getenv("SERVE_SIM_TEST_D"), "a=b") == 0,
        "only the first '=' separates the name from the value");

  char bad_name[] = "=novalue";
  CHECK(apply_env(bad_name) != 0, "a pair setenv refuses is reported as a failure");
}

// Runs immediate and scheduled loads and captures their diagnostics.
static char *load_and_capture(const char *config_body) {
  static char captured[4096];
  char log_path[1024];
  snprintf(log_path, sizeof log_path, "/tmp/serve-sim-capability-loader-test-%d-stderr", getpid());

  char *config_path = write_temp("load-config", config_body, strlen(config_body));
  struct Load *load = calloc(1, sizeof *load);
  if (load == NULL) abort();
  snprintf(load->exec_path, sizeof load->exec_path, "%s",
           "/devices/UDID/data/Containers/Bundle/Application/ABC/Fixture.app/Fixture");
  snprintf(load->config_path, sizeof load->config_path, "%s", config_path);

  fflush(stderr);
  int saved = dup(STDERR_FILENO);
  if (saved < 0) abort();
  int sink = open(log_path, O_WRONLY | O_CREAT | O_TRUNC, 0600);
  if (sink < 0) abort();
  if (dup2(sink, STDERR_FILENO) < 0) abort();
  close(sink);

  load_capabilities(load);
  run_scheduled();
  free_load(load);

  fflush(stderr);
  if (dup2(saved, STDERR_FILENO) < 0) abort();
  close(saved);

  FILE *file = fopen(log_path, "r");
  if (file == NULL) abort();
  size_t n = fread(captured, 1, sizeof captured - 1, file);
  captured[n] = '\0';
  fclose(file);
  unlink(log_path);
  return captured;
}


static void test_load_capabilities(void) {
  char *out = load_and_capture("all\t/opt/serve-sim-missing.dylib\t\n");
  CHECK(strstr(out, "could not load /opt/serve-sim-missing.dylib") != NULL,
        "a dylib that will not load is reported");

  out = load_and_capture("all\t/opt/serve-sim-missing.dylib\t=novalue\n");
  CHECK(strstr(out, "not loading /opt/serve-sim-missing.dylib") != NULL,
        "an environment that cannot be applied blocks the load");
  CHECK(strstr(out, "could not load") == NULL,
        "a blocked load is not attempted anyway");

  out = load_and_capture("user\t/opt/other.dylib\t\n");
  CHECK(strstr(out, "could not load /opt/other.dylib") != NULL,
        "a user-scoped capability is attempted in a user app");

  out = load_and_capture("nonsense\t/opt/other.dylib\t\n");
  CHECK(strstr(out, "unknown scope 'nonsense'") != NULL, "an unknown scope is reported");

  char loaded_marker[1024];
  snprintf(loaded_marker, sizeof loaded_marker, "/tmp/serve-sim-host-probe-%d.txt", getpid());
  unlink(loaded_marker);
  char line[4096];
  snprintf(line, sizeof line, "all\t%s\tSERVE_SIM_HOST_PROBE_FILE=%s\n",
           SERVE_SIM_TEST_DYLIB, loaded_marker);
  out = load_and_capture(line);
  CHECK(out[0] == '\0', "a capability that loads reports nothing");
  FILE *marker = fopen(loaded_marker, "r");
  CHECK(marker != NULL, "the capability dylib was dlopened");
  if (marker != NULL) fclose(marker);
  unlink(loaded_marker);

  // Listed late but with no delay, so it must still be attempted first.
  out = load_and_capture("all\t/opt/serve-sim-late.dylib\t\t400\n"
                         "all\t/opt/serve-sim-early.dylib\t\t0\n");
  {
    char *early = strstr(out, "/opt/serve-sim-early.dylib");
    char *late = strstr(out, "/opt/serve-sim-late.dylib");
    CHECK(early != NULL && late != NULL, "both capabilities were attempted");
    CHECK(early != NULL && late != NULL && early < late,
          "a capability with no delay is loaded before a delayed one");
  }

  char many[MAX_CONFIG_BYTES] = "";
  snprintf(line, sizeof line, "all\t%s\t\n", SERVE_SIM_TEST_DYLIB);
  for (size_t i = 0; i < MAX_CAPABILITIES; i++) strcat(many, line);
  out = load_and_capture(many);
  CHECK(strstr(out, "ignoring the rest") == NULL, "exactly 64 applicable entries do not warn");
  strcat(many, line);
  out = load_and_capture(many);
  CHECK(strstr(out, "more than 64 capabilities apply; ignoring the rest") != NULL,
        "extra applicable entries report truncation");

  char oversized[MAX_CONFIG_BYTES + 16];
  memset(oversized, 'x', sizeof oversized);
  oversized[sizeof oversized - 1] = '\0';
  out = load_and_capture(oversized);
  CHECK(strstr(out, "no capabilities loaded") != NULL,
        "a config over the limit loads nothing");
}

static void test_delayed_reload(void) {
  struct Load *load = calloc(1, sizeof *load);
  if (load == NULL) abort();
  char line[4096];
  snprintf(line, sizeof line, "all\t%s\tSERVE_SIM_DELAY_TEST=old\t10000\n", SERVE_SIM_TEST_DYLIB);
  char *path = write_temp("delayed", line, strlen(line));
  snprintf(load->config_path, sizeof load->config_path, "%s", path);
  unsigned before = dlopen_count;
  load_capabilities(load);
  CHECK(scheduled_count == 1, "delayed load returns with a scheduled callback");
  CHECK(dlopen_count == before, "delay does not load synchronously");
  load_capabilities(load);
  CHECK(scheduled_count == 1, "unchanged config does not duplicate pending loads");

  snprintf(line, sizeof line, "all\t%s\tSERVE_SIM_DELAY_TEST=new\t10000\n", SERVE_SIM_TEST_DYLIB);
  FILE *file = fopen(path, "w");
  if (!file) abort();
  fputs(line, file);
  fclose(file);
  run_scheduled();
  CHECK(dlopen_count == before, "pending callback refuses reconfigured contents");
  CHECK(scheduled_count == 1, "replacement gets its own delay");
  run_scheduled();
  CHECK(dlopen_count == before + 1, "replacement loads once");
  CHECK(strcmp(getenv("SERVE_SIM_DELAY_TEST"), "new") == 0, "only the replacement environment applies");
  load_capabilities(load);
  CHECK(scheduled_count == 0 && dlopen_count == before + 1, "loaded capability is not scheduled or dlopened again");
  free_load(load);

  load = calloc(1, sizeof *load);
  if (load == NULL) abort();
  snprintf(load->config_path, sizeof load->config_path, "%s", path);
  load_capabilities(load);
  unlink(path);
  run_scheduled();
  CHECK(dlopen_count == before + 1, "removing config cancels a pending load even before a watch event");
  free_load(load);
}

static unsigned startup_calls;

static void startup_callback(void) {
  CHECK(strcmp(getenv("SERVE_SIM_STARTUP_TEST"), "armed") == 0, "startup environment precedes callback");
  startup_calls++;
}

static void test_startup_registration(void) {
  Dl_info image;
  CHECK(dladdr((const void *)startup_callback, &image) != 0, "startup image resolves");
  const char *old_tmp = getenv("TMPDIR");
  const char *old_config = getenv(CONFIG_VAR);
  char *saved_tmp = old_tmp ? strdup(old_tmp) : NULL;
  char *saved_config = old_config ? strdup(old_config) : NULL;
  char line[4096];
  snprintf(line, sizeof line, "startup\tall\t%s\tSERVE_SIM_STARTUP_TEST=armed\t0\n", image.dli_fname);
  char *path = write_temp("startup", line, strlen(line));
  setenv("TMPDIR", "/device/Containers/Data/Application/test/tmp", 1);
  setenv(CONFIG_VAR, path, 1);
  serve_sim_startup(startup_callback);
  CHECK(startup_calls == 1, "startup authorizes the actual callback image");

  const char *scopes[] = {"user", "unknown"};
  for (size_t i = 0; i < sizeof scopes / sizeof scopes[0]; i++) {
    snprintf(line, sizeof line, "startup\t%s\t%s\tSERVE_SIM_STARTUP_TEST=armed\t0\n", scopes[i], image.dli_fname);
    FILE *file = fopen(path, "w");
    if (!file) abort();
    fputs(line, file); fclose(file);
    unsetenv("SERVE_SIM_STARTUP_TEST");
    serve_sim_startup(startup_callback);
    CHECK(startup_calls == 1 && getenv("SERVE_SIM_STARTUP_TEST") == NULL, "excluded scope cannot apply environment or callback");
  }
  snprintf(line, sizeof line, "startup\tall\t%s\tSERVE_SIM_STARTUP_TEST=armed\t0\n", SERVE_SIM_TEST_DYLIB);
  FILE *file = fopen(path, "w");
  if (!file) abort();
  fputs(line, file); fclose(file);
  serve_sim_startup(startup_callback);
  CHECK(startup_calls == 1, "startup refuses a different image");

  struct Load *load = calloc(1, sizeof *load);
  if (!load) abort();
  snprintf(load->config_path, sizeof load->config_path, "%s", path);
  unsigned before = dlopen_count;
  load_capabilities(load);
  CHECK(dlopen_count == before && getenv("SERVE_SIM_STARTUP_TEST") == NULL, "startup records never hotload on the deferred path");
  free_load(load);

  unlink(path);
  serve_sim_startup(startup_callback);
  CHECK(startup_calls == 1, "removed startup config stays inert");
  if (saved_tmp) setenv("TMPDIR", saved_tmp, 1); else unsetenv("TMPDIR");
  if (saved_config) setenv(CONFIG_VAR, saved_config, 1); else unsetenv(CONFIG_VAR);
  free(saved_tmp); free(saved_config);
}

static void test_process_startup_registration(void) {
  Dl_info image;
  CHECK(dladdr((const void *)startup_callback, &image) != 0, "process startup image resolves");
  const char *old_tmp = getenv("TMPDIR"), *old_config = getenv(CONFIG_VAR);
  char *saved_tmp = old_tmp ? strdup(old_tmp) : NULL;
  char *saved_config = old_config ? strdup(old_config) : NULL;
  char line[4096];
  snprintf(line, sizeof line, "startup\tprocess\t%s\tSERVE_SIM_STARTUP_TEST=armed;SERVE_SIM_EGRESS_POLICY_FILE=/owned/same-page\t0\n", image.dli_fname);
  char *path = write_temp("process-startup", line, strlen(line));
  setenv("TMPDIR", "/non-app/helper/tmp", 1);
  setenv(CONFIG_VAR, path, 1);
  unsigned before = startup_calls;
  serve_sim_startup(startup_callback);
  CHECK(startup_calls == before, "app entry point cannot activate process scope");
  serve_sim_startup_all_processes(startup_callback);
  CHECK(startup_calls == before + 1, "nonapp startup discovers its resident record");
  CHECK(strcmp(getenv("SERVE_SIM_EGRESS_POLICY_FILE"), "/owned/same-page") == 0, "nonapp gets the immutable page path");
  serve_sim_startup_all_processes(startup_callback);
  CHECK(startup_calls == before + 2, "a later nonapp callback finds the same enrollment");
  CHECK(strcmp(getenv("SERVE_SIM_EGRESS_POLICY_FILE"), "/owned/same-page") == 0, "later nonapp gets the same page");
  char deferred[] = "process\t/owned/guard.dylib\t";
  char *dylib, *env;
  unsigned delay;
  CHECK(!capability_applies(deferred, "/helper", &dylib, &env, &delay), "process scope cannot load through deferred parser");
  unlink(path);
  serve_sim_startup_all_processes(startup_callback);
  CHECK(startup_calls == before + 2, "missing resident startup record cannot initialize");
  if (saved_tmp) setenv("TMPDIR", saved_tmp, 1); else unsetenv("TMPDIR");
  if (saved_config) setenv(CONFIG_VAR, saved_config, 1); else unsetenv(CONFIG_VAR);
  unsetenv("SERVE_SIM_EGRESS_POLICY_FILE");
  free(saved_tmp); free(saved_config);
}

static uint64_t elapsed_ms(uint64_t start_ns) {
  return (clock_gettime_nsec_np(CLOCK_UPTIME_RAW) - start_ns) / NSEC_PER_MSEC;
}

// A deadline built from the shifted clock must expire after its real duration, not hang
// (a later time) or pass at once (an earlier one).
static void check_deadlines(int64_t offset_ns, const char *what) {
  serve_sim_set_wall_clock_offset(offset_ns);
  char label[160];

  static pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
  static pthread_cond_t cond = PTHREAD_COND_INITIALIZER;
  struct timespec deadline;
  shifted_clock_gettime(CLOCK_REALTIME, &deadline);
  deadline.tv_nsec += 200 * NSEC_PER_MSEC;
  if (deadline.tv_nsec >= (long)NSEC_PER_SEC) {
    deadline.tv_sec += 1;
    deadline.tv_nsec -= (long)NSEC_PER_SEC;
  }
  // A watchdog, so a deadline that never expires fails the test instead of hanging it.
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 3 * (int64_t)NSEC_PER_SEC),
                 dispatch_get_global_queue(QOS_CLASS_DEFAULT, 0), ^{
                   pthread_mutex_lock(&mutex);
                   pthread_cond_signal(&cond);
                   pthread_mutex_unlock(&mutex);
                 });
  pthread_mutex_lock(&mutex);
  uint64_t start = clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
  int result = shifted_pthread_cond_timedwait(&cond, &mutex, &deadline);
  uint64_t waited = elapsed_ms(start);
  pthread_mutex_unlock(&mutex);
  snprintf(label, sizeof label, "a condition deadline takes its real time (%s, %llu ms)", what,
           (unsigned long long)waited);
  CHECK(result == ETIMEDOUT && waited >= 150 && waited < 1500, label);

  dispatch_semaphore_t fired = dispatch_semaphore_create(0);
  struct timespec now;
  shifted_clock_gettime(CLOCK_REALTIME, &now);
  start = clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
  dispatch_after(shifted_dispatch_walltime(&now, 200 * (int64_t)NSEC_PER_MSEC),
                 dispatch_get_global_queue(QOS_CLASS_DEFAULT, 0), ^{
                   dispatch_semaphore_signal(fired);
                 });
  long timedOut =
      dispatch_semaphore_wait(fired, dispatch_time(DISPATCH_TIME_NOW, 3 * (int64_t)NSEC_PER_SEC));
  waited = elapsed_ms(start);
  snprintf(label, sizeof label, "a dispatch wall deadline takes its real time (%s, %llu ms)", what,
           (unsigned long long)waited);
  CHECK(timedOut == 0 && waited >= 150 && waited < 1500, label);
  serve_sim_set_wall_clock_offset(0);
}

// The wrappers are reached directly: dyld does not interpose for an executable.
static void test_wall_clock(void) {
  struct timespec time = {10, 200000000};
  shift_wall_clock(&time, -1500000000LL);
  CHECK(time.tv_sec == 8 && time.tv_nsec == 700000000, "a negative offset borrows a second");
  time = (struct timespec){0, 0};
  shift_wall_clock(&time, -1);
  CHECK(time.tv_sec == -1 && time.tv_nsec == 999999999, "the nanoseconds stay positive");
  // "Wait forever" deadlines stay as they are, instead of wrapping into the past.
  time = (struct timespec){LONG_MAX, 0};
  shift_wall_clock(&time, -31536000LL * (int64_t)NSEC_PER_SEC);
  CHECK(time.tv_sec > LONG_MAX / 2, "a forever deadline moved back stays far in the future");
  time = (struct timespec){LONG_MAX, 999999999};
  shift_wall_clock(&time, 31536000LL * (int64_t)NSEC_PER_SEC);
  CHECK(time.tv_sec == LONG_MAX, "a forever deadline moved forward stays forever");
  time = (struct timespec){LONG_MIN, 0};
  shift_wall_clock(&time, -1);
  CHECK(time.tv_sec == LONG_MIN && time.tv_nsec == 0,
        "a lower-bound overflow leaves the whole time unchanged");
  time = (struct timespec){LONG_MAX, 999999999};
  shift_wall_clock(&time, 1);
  CHECK(time.tv_sec == LONG_MAX && time.tv_nsec == 999999999,
        "a nanosecond carry at the upper bound leaves the whole time unchanged");
  // Exercise both ends of the accepted 200-year range with subsecond carries.
  const int64_t large = 6300000000000LL * (int64_t)NSEC_PER_MSEC;
  for (int sign = -1; sign <= 1; sign += 2) {
    time = (struct timespec){2000000000, 999999999};
    shift_wall_clock(&time, sign * large + sign);
    CHECK(time.tv_sec == 2000000000 + sign * 6300000000LL + (sign > 0 ? 1 : 0),
          "a maximum supported offset normalizes seconds");
    CHECK(time.tv_nsec == (sign > 0 ? 0 : 999999998),
          "a maximum supported offset normalizes nanoseconds");
  }

  const int64_t year = 31536000LL * (int64_t)NSEC_PER_SEC;
  struct timespec real, shifted, monotonic, shifted_monotonic;
  CHECK(shifted_clock_gettime(CLOCK_REALTIME, &shifted) == 0, "no offset reads the clock");
  clock_gettime(CLOCK_REALTIME, &real);
  CHECK(llabs((long long)(real.tv_sec - shifted.tv_sec)) <= 1, "no offset passes straight through");

  serve_sim_set_wall_clock_offset(year);
  shifted_clock_gettime(CLOCK_REALTIME, &shifted);
  clock_gettime(CLOCK_REALTIME, &real);
  CHECK(shifted.tv_sec - real.tv_sec >= 31535999 && shifted.tv_sec - real.tv_sec <= 31536000,
        "clock_gettime shifts the wall clock");
  struct timeval day;
  shifted_gettimeofday(&day, NULL);
  CHECK(day.tv_sec - real.tv_sec >= 31535999 && day.tv_sec - real.tv_sec <= 31536001,
        "gettimeofday shifts the wall clock");
  CHECK(shifted_time(NULL) - real.tv_sec >= 31535999 && shifted_time(NULL) - real.tv_sec <= 31536001,
        "time shifts the wall clock");
  uint64_t ns = shifted_clock_gettime_nsec_np(CLOCK_REALTIME) / NSEC_PER_SEC;
  CHECK(ns >= (uint64_t)real.tv_sec + 31535999 && ns <= (uint64_t)real.tv_sec + 31536001,
        "clock_gettime_nsec_np shifts the wall clock");
  struct timespec utc;
  CHECK(shifted_timespec_get(&utc, TIME_UTC) == TIME_UTC, "timespec_get reads the clock");
  CHECK(utc.tv_sec - real.tv_sec >= 31535999 && utc.tv_sec - real.tv_sec <= 31536001,
        "timespec_get shifts the wall clock");
  clock_gettime(CLOCK_MONOTONIC, &monotonic);
  shifted_clock_gettime(CLOCK_MONOTONIC, &shifted_monotonic);
  CHECK(llabs((long long)(shifted_monotonic.tv_sec - monotonic.tv_sec)) <= 1,
        "the monotonic clock stays real");
  const clockid_t unshifted_clocks[] = {CLOCK_MONOTONIC, CLOCK_MONOTONIC_RAW,
                                      CLOCK_MONOTONIC_RAW_APPROX, CLOCK_UPTIME_RAW,
                                      CLOCK_UPTIME_RAW_APPROX, CLOCK_PROCESS_CPUTIME_ID,
                                      CLOCK_THREAD_CPUTIME_ID};
  for (size_t i = 0; i < sizeof unshifted_clocks / sizeof unshifted_clocks[0]; i++) {
    uint64_t before = clock_gettime_nsec_np(unshifted_clocks[i]);
    uint64_t after = shifted_clock_gettime_nsec_np(unshifted_clocks[i]);
    CHECK(after >= before && after - before < NSEC_PER_SEC,
          "non-realtime nanosecond clocks remain unshifted");
  }
  time_t out;
  time_t returned = shifted_time(&out);
  CHECK(returned == out, "time writes the same shifted value it returns");
  struct timespec invalid = {123, 456};
  CHECK(shifted_timespec_get(&invalid, -1) == 0 && invalid.tv_sec == 123 && invalid.tv_nsec == 456,
        "an unsupported timespec_get base preserves its result and output");
  errno = 0;
  CHECK(shifted_clock_gettime((clockid_t)-1, &invalid) == -1 && errno == EINVAL &&
            invalid.tv_sec == 123 && invalid.tv_nsec == 456,
        "an invalid clock preserves its error and output");
  CHECK(shifted_clock_gettime_nsec_np((clockid_t)-1) == 0,
        "an invalid nanosecond clock stays zero");

  serve_sim_set_wall_clock_offset(-year);
  shifted_clock_gettime(CLOCK_REALTIME, &shifted);
  clock_gettime(CLOCK_REALTIME, &real);
  CHECK(real.tv_sec - shifted.tv_sec >= 31535999 && real.tv_sec - shifted.tv_sec <= 31536000,
        "a negative offset moves the clock back");
  serve_sim_set_wall_clock_offset(0);

  serve_sim_set_wall_clock_offset(year);
  // dispatch_time: AddressSanitizer replaces dispatch_async and others with its own.
  CHECK(offset_for((const void *)dispatch_time) == 0, "libdispatch reads the real clock");
  CHECK(offset_for((const void *)test_wall_clock) == year, "everything else reads the shifted clock");
  serve_sim_set_wall_clock_offset(0);

  check_deadlines(0, "no offset");
  check_deadlines(year, "a year later");
  check_deadlines(-year, "a year earlier");

  // A NULL dispatch base means the real current time, independent of the override.
  serve_sim_set_wall_clock_offset(year);
  uint64_t before = dispatch_walltime(NULL, 500 * (int64_t)NSEC_PER_MSEC);
  uint64_t after = shifted_dispatch_walltime(NULL, 500 * (int64_t)NSEC_PER_MSEC);
  CHECK(before >= after && before - after < NSEC_PER_SEC,
        "dispatch deadlines relative to now keep the real clock");
  CHECK(shifted_dispatch_walltime(&(struct timespec){LONG_MAX, 0}, 0) == DISPATCH_TIME_FOREVER,
        "an explicit forever dispatch deadline stays forever");
  serve_sim_set_wall_clock_offset(0);
}

int main(void) {
  test_read_config();
  test_capability_applies();
  test_apply_env();
  test_load_capabilities();
  test_delayed_reload();
  test_startup_registration();
  test_process_startup_registration();
  test_wall_clock();
  remove_temps();
  if (failures == 0) fprintf(stdout, "ok\n");
  return failures == 0 ? 0 : 1;
}

// Host-only identity probe. It does not start or control a Simulator.
#include <errno.h>
#include <inttypes.h>
#include <libproc.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/sysctl.h>
#include <time.h>
#include <unistd.h>

static int device_id(const char *text) {
  if (strlen(text) != 36) return 0;
  for (size_t i = 0; i < 36; i++) {
    if (i == 8 || i == 13 || i == 18 || i == 23) { if (text[i] != '-') return 0; }
    else if (!((text[i] >= '0' && text[i] <= '9') || (text[i] >= 'A' && text[i] <= 'F') ||
               (text[i] >= 'a' && text[i] <= 'f'))) return 0;
  }
  return 1;
}

static int same_process(const struct proc_bsdinfo *a, const struct proc_bsdinfo *b) {
  return a->pbi_pid == b->pbi_pid && a->pbi_start_tvsec == b->pbi_start_tvsec &&
         a->pbi_start_tvusec == b->pbi_start_tvusec;
}

static int is_exec_launchd_candidate(const struct proc_bsdinfo *info, uid_t uid) {
  return info->pbi_uid == uid && strcmp(info->pbi_comm, "launchd_sim") == 0 &&
         (info->pbi_flags & PROC_FLAG_EXEC) != 0;
}

static int is_launchd_path(const char *path) {
  const char *name = strrchr(path, '/');
  return name != NULL && strcmp(name + 1, "launchd_sim") == 0;
}

// Confirm a same-process, same-UID candidate that renamed away from launchd_sim
// has also left the launchd_sim executable path (or exited).
// Returns 1 when safe to skip, 0 if still on the launchd_sim path, -1 on path
// lookup failure, or -2 when post-path identity confirmation fails.
static int renamed_child_state(int pid, const struct proc_bsdinfo *before, uid_t uid,
                               int *error_out) {
  char path[PROC_PIDPATHINFO_MAXSIZE];
  errno = 0;
  if (proc_pidpath(pid, path, sizeof path) <= 0) {
    int err = errno;
    if (err == ESRCH) return 1;
    if (error_out) *error_out = err;
    return -1;
  }
  if (is_launchd_path(path)) return 0;
  struct proc_bsdinfo confirm;
  errno = 0;
  int count = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &confirm, sizeof confirm);
  if (count == 0 && errno == ESRCH) return 1;
  if (count == (int)sizeof confirm && same_process(before, &confirm) &&
      confirm.pbi_uid == uid && (confirm.pbi_flags & PROC_FLAG_EXEC) != 0 &&
      strcmp(confirm.pbi_comm, "launchd_sim") != 0)
    return 1;
  if (error_out) *error_out = count != (int)sizeof confirm ? errno : 0;
  return -2;
}

// Require the launchd bootstrap argument's complete device suffix, not a UDID substring.
static int device_argument(int pid, const char *suffix) {
  const int argument_limit = 4 * 1024 * 1024;
  int mib[] = { CTL_KERN, KERN_PROCARGS2, pid };
  size_t size = 0;
  int maximum = 0;
  size_t maximum_size = sizeof maximum;
  if (sysctlbyname("kern.argmax", &maximum, &maximum_size, NULL, 0) != 0) return -1;
  if (maximum <= 0 || maximum > argument_limit) { errno = EOVERFLOW; return -1; }
  size = (size_t)maximum;
  char *buffer = calloc(1, size + 1);
  if (!buffer) return -1;
  if (sysctl(mib, 3, buffer, &size, NULL, 0) != 0) {
    int error = errno;
    free(buffer);
    errno = error;
    return -1;
  }
  if (size < sizeof(int)) {
    free(buffer);
    errno = EINVAL;
    return -1;
  }
  int argc;
  memcpy(&argc, buffer, sizeof argc);
  char *cursor = buffer + sizeof argc, *end = buffer + size;
  // Executable path and padding precede argv[0].
  size_t length = strnlen(cursor, (size_t)(end - cursor));
  cursor += length;
  while (cursor < end && !*cursor) cursor++;
  int found = 0;
  for (int i = 0; i < argc && cursor < end; i++) {
    length = strnlen(cursor, (size_t)(end - cursor));
    if (length == (size_t)(end - cursor)) break;
    size_t wanted = strlen(suffix);
    if (length >= wanted && strcasecmp(cursor + length - wanted, suffix) == 0) found = 1;
    cursor += length + 1;
  }
  free(buffer);
  return found;
}

static int scan_failure(int *pids, int pid, const char *operation, int error) {
  free(pids);
  fprintf(stderr, "%s for process %d%s%s\n", operation, pid,
          error ? ": " : "", error ? strerror(error) : "");
  return 1;
}

static void print_identity(const struct proc_bsdinfo *info) {
  if (!info->pbi_pid) { puts("null"); return; }
  printf("{\"pid\":%u,\"startedAt\":\"%" PRIu64 ":%" PRIu64 "\"}\n",
         info->pbi_pid, info->pbi_start_tvsec, info->pbi_start_tvusec);
}

// Reclamation can distinguish a reused PID without assuming an unreadable PID is gone.
static int process_identity(const char *text) {
  char *end;
  errno = 0;
  long value = strtol(text, &end, 10);
  if (errno || text[0] < '0' || text[0] > '9' || *end || value <= 1 || value > INT_MAX) {
    fprintf(stderr, "expected an exact process PID\n");
    return 2;
  }
  int pid = (int)value;
  struct proc_bsdinfo info = {0};
  errno = 0;
  if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof info) != (int)sizeof info) {
    if (errno != ESRCH) return scan_failure(NULL, pid, "read recorded process identity", errno);
    puts("null");
    return 0;
  }
  if (info.pbi_pid != (unsigned)pid)
    return scan_failure(NULL, pid, "unexpected recorded process identity", 0);
  print_identity(&info);
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 3 && strcmp(argv[1], "--process") == 0) return process_identity(argv[2]);
  if (argc != 2 || !device_id(argv[1])) { fprintf(stderr, "usage: serve-sim-egress-boot-identity UDID\n"); return 2; }
  char suffix[128];
  snprintf(suffix, sizeof suffix, "/Devices/%s/data/var/run/launchd_bootstrap.plist", argv[1]);
  const uid_t uid = getuid();
  int bytes = proc_listpids(PROC_UID_ONLY, uid, NULL, 0);
  if (bytes <= 0 || bytes > INT_MAX / 2) return scan_failure(NULL, 0, "cannot size process list", 0);
  int capacity = bytes * 2;
  int *pids = calloc(1, (size_t)capacity);
  if (!pids) return scan_failure(NULL, 0, "allocate process list", errno);
  bytes = proc_listpids(PROC_UID_ONLY, uid, pids, capacity);
  if (bytes <= 0 || bytes >= capacity) return scan_failure(pids, 0, "incomplete process list", 0);
  struct proc_bsdinfo selected = {0};
  const int max_argument_attempts = 11;
  const long retry_delay_ns = 5 * 1000 * 1000;
  for (size_t i = 0; i < (size_t)bytes / sizeof(int); i++) {
    if (pids[i] <= 1) continue;
    struct proc_bsdinfo before, after;
    errno = 0;
    int count = proc_pidinfo(pids[i], PROC_PIDTBSDINFO, 0, &before, sizeof before);
    if (count != (int)sizeof before) {
      if (errno == ESRCH) continue;
      return scan_failure(pids, pids[i], "read process identity", errno);
    }
    // @ref LLP 0007.000#resident-boot-reclamation — ignore unrelated and pre-exec children
    // Unrelated processes can outlive their executable path, and launchd_sim's
    // pre-exec fork/posix_spawn children inherit its name and text vnode while
    // KERN_PROCARGS2 still rejects inactive posix_spawn tasks with EINVAL.
    if (!is_exec_launchd_candidate(&before, uid)) continue;
    char path[PROC_PIDPATHINFO_MAXSIZE];
    errno = 0;
    if (proc_pidpath(pids[i], path, sizeof path) <= 0) {
      if (errno == ESRCH) continue;
      return scan_failure(pids, pids[i], "read process path", errno);
    }
    if (!is_launchd_path(path)) continue;
    int matches = -1;
    int error = 0;
    int disappeared = 0;
    int renamed_child = 0;
    for (int attempt = 0; attempt < max_argument_attempts; attempt++) {
      if (!renamed_child) {
        errno = 0;
        matches = device_argument(pids[i], suffix);
        if (matches >= 0) break;
        error = errno;
      }
      // The process can exit between the path lookup and the argument read,
      // briefly return EINVAL while posix_spawn finishes enabling task IPC, or
      // rename via exec after a torn proc_pidbsdinfo read of p_comm and P_EXEC.
      errno = 0;
      int count_after = proc_pidinfo(pids[i], PROC_PIDTBSDINFO, 0, &after, sizeof after);
      if (count_after == 0 && errno == ESRCH) {
        disappeared = 1;
        break;
      }
      if (error != EINVAL || count_after != (int)sizeof after ||
          !same_process(&before, &after) || after.pbi_uid != uid ||
          !(after.pbi_flags & PROC_FLAG_EXEC))
        break;
      if (strcmp(after.pbi_comm, "launchd_sim") != 0) {
        renamed_child = 1;
        int path_error = 0;
        int state = renamed_child_state(pids[i], &before, uid, &path_error);
        if (state == 1) {
          disappeared = 1;
          break;
        }
        if (state == -1) return scan_failure(pids, pids[i], "read process path", path_error);
        if (state == -2)
          return scan_failure(pids, pids[i], "cannot confirm Simulator boot candidate identity",
                              path_error);
      } else if (renamed_child) {
        break;
      }
      if (attempt + 1 == max_argument_attempts) break;
      const struct timespec delay = { .tv_sec = 0, .tv_nsec = retry_delay_ns };
      nanosleep(&delay, NULL);
    }
    if (disappeared) continue;
    if (matches < 0) return scan_failure(pids, pids[i], "read Simulator boot arguments", error);
    errno = 0;
    int count_after = proc_pidinfo(pids[i], PROC_PIDTBSDINFO, 0, &after, sizeof after);
    if (count_after != (int)sizeof after || !same_process(&before, &after) ||
        !is_exec_launchd_candidate(&after, uid)) {
      int read_error = count_after != (int)sizeof after ? errno : 0;
      if (!matches && count_after == 0 && read_error == ESRCH) continue;
      if (!matches && count_after == (int)sizeof after && same_process(&before, &after) &&
          after.pbi_uid == uid && (after.pbi_flags & PROC_FLAG_EXEC) != 0 &&
          strcmp(after.pbi_comm, "launchd_sim") != 0) {
        int path_error = 0;
        int state = renamed_child_state(pids[i], &before, uid, &path_error);
        if (state == 1) continue;
        if (state == -1) return scan_failure(pids, pids[i], "read process path", path_error);
        return scan_failure(pids, pids[i], "cannot confirm Simulator boot candidate identity",
                            path_error);
      }
      return scan_failure(pids, pids[i], "cannot confirm Simulator boot candidate identity",
                          read_error);
    }
    if (!matches) continue;
    if (selected.pbi_pid != 0)
      return scan_failure(pids, pids[i], "cannot confirm unique Simulator boot identity", 0);
    selected = after;
  }
  free(pids);
  print_identity(&selected);
  return 0;
}

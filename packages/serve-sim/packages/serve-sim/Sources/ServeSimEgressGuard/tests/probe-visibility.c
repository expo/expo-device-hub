// Deterministic visibility failures for the real probe's process enumeration.
#include <errno.h>
#include <libproc.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/sysctl.h>
#include <unistd.h>

static int is_mode(const char *mode) {
  const char *failure = getenv("EG_TEST_PROBE_ERROR");
  return failure && strcmp(failure, mode) == 0;
}

static int is_renamed_nonmatch(void) {
  return is_mode("ARGS_RENAMED_NONMATCH") || is_mode("ARGS_RENAMED_PATH_EACCES") ||
         is_mode("ARGS_RENAMED_PATH_REUSED_PID");
}

static int write_procargs(void *out, size_t *out_size, const char *udid) {
  if (!out || !out_size || !udid) {
    errno = EINVAL;
    return -1;
  }
  char arg1[256];
  int arg1_len = snprintf(
      arg1, sizeof arg1,
      "/Users/example/Library/Developer/CoreSimulator/Devices/%s/data/var/run/launchd_bootstrap.plist",
      udid);
  if (arg1_len <= 0 || (size_t)arg1_len >= sizeof arg1) {
    errno = EINVAL;
    return -1;
  }
  const char exec_path[] = "/stub/launchd_sim";
  const char arg0[] = "/stub/launchd_sim";
  const int argc_value = 2;
  const size_t total =
      sizeof argc_value + sizeof exec_path + 1 + sizeof arg0 + (size_t)arg1_len + 1;
  if (*out_size < total) {
    errno = ENOMEM;
    return -1;
  }
  char *cursor = out;
  memcpy(cursor, &argc_value, sizeof argc_value);
  cursor += sizeof argc_value;
  memcpy(cursor, exec_path, sizeof exec_path);
  cursor += sizeof exec_path;
  *cursor++ = '\0';
  memcpy(cursor, arg0, sizeof arg0);
  cursor += sizeof arg0;
  memcpy(cursor, arg1, (size_t)arg1_len + 1);
  *out_size = total;
  return 0;
}

int proc_listpids(uint32_t type, uint32_t uid, void *buffer, int bytes) {
  if (type != PROC_UID_ONLY || uid != getuid()) {
    fprintf(stderr, "probe must enumerate only its own UID\n");
    errno = EINVAL;
    return -1;
  }
  if (is_mode("PRE_EXEC_CHILD") || is_mode("ARGS_RENAMED_EXEC_CHILD") ||
      is_renamed_nonmatch()) {
    const int needed = (int)(2 * sizeof(int));
    if (!buffer) return needed;
    if (bytes < needed) return -1;
    int *pids = buffer;
    pids[0] = 424242;
    pids[1] = 424243;
    return needed;
  }
  if (!buffer) return (int)sizeof(int);
  if (bytes < (int)sizeof(int)) return -1;
  *(int *)buffer = 424242;
  return (int)sizeof(int);
}

int proc_pidinfo(int pid, int flavor, uint64_t argument, void *buffer, int bytes) {
  (void)flavor;
  (void)argument;
  const char *failure = getenv("EG_TEST_PROBE_ERROR");
  static int identity_reads;
  const int call = pid == 424242 ? ++identity_reads : 0;
  int is_args_test = failure && strncmp(failure, "ARGS_", 5) == 0;
  int is_pre_exec_test = is_mode("PRE_EXEC_CHILD");
  if (((is_mode("ARGS_EXITED") || is_mode("ARGS_EXITED_EACCES") ||
        is_mode("ARGS_NONMATCH_EXITED") || is_mode("ARGS_MATCH_EXITED")) &&
       call > 1) ||
      (is_mode("ARGS_EXITED_ON_RETRY_EINVAL") && call >= 3)) {
    errno = ESRCH;
    return 0;
  }
  if (failure && (strstr(failure, "PATH") || is_args_test || is_pre_exec_test)) {
    if (bytes != (int)sizeof(struct proc_bsdinfo)) return 0;
    struct proc_bsdinfo *info = buffer;
    memset(info, 0, sizeof *info);
    info->pbi_pid = (uint32_t)pid;
    info->pbi_uid = getuid();
    info->pbi_start_tvsec = 1000;
    info->pbi_start_tvusec = 100;
    if (is_pre_exec_test) {
      strcpy(info->pbi_comm, "launchd_sim");
      if (pid == 424242) {
        info->pbi_ppid = 424243;
        info->pbi_flags = PROC_FLAG_LP64;
        info->pbi_start_tvusec = 200;
      } else {
        info->pbi_ppid = 1;
        info->pbi_flags = PROC_FLAG_LP64 | PROC_FLAG_EXEC;
      }
      return bytes;
    }
    if (is_mode("ARGS_RENAMED_EXEC_CHILD") || is_renamed_nonmatch()) {
      info->pbi_flags = PROC_FLAG_LP64 | PROC_FLAG_EXEC;
      if (pid == 424242) {
        info->pbi_ppid = 424243;
        info->pbi_start_tvusec = 200;
        strcpy(info->pbi_comm, call == 1 ? "launchd_sim" : "SpringBoard");
        if (is_mode("ARGS_RENAMED_PATH_REUSED_PID") && call >= 3) {
          info->pbi_start_tvusec = 999;
        }
      } else {
        info->pbi_ppid = 1;
        strcpy(info->pbi_comm, "launchd_sim");
      }
      return bytes;
    }
    if ((is_mode("ARGS_REUSED_PID_EINVAL") && call > 1) ||
        (is_mode("ARGS_RETRY_REUSED_NONMATCH") && call >= 3)) {
      info->pbi_start_tvusec = 999;
    }
    int is_candidate = is_args_test || strcmp(failure, "CANDIDATE_PATH") == 0;
    if ((is_mode("ARGS_CHANGED_COMM_EINVAL") || is_mode("ARGS_MATCH_CHANGED_COMM") ||
         is_mode("ARGS_NONMATCH_CHANGED_COMM_SAME_PATH")) &&
        call > 1) {
      is_candidate = 0;
    }
    strcpy(info->pbi_comm, is_candidate ? "launchd_sim" : "unrelated");
    info->pbi_flags = PROC_FLAG_LP64 | PROC_FLAG_EXEC;
    return bytes;
  }
  errno = failure && strcmp(failure, "ESRCH") == 0 ? ESRCH : EPERM;
  return 0;
}

int proc_pidpath(int pid, void *buffer, uint32_t size) {
  const char *failure = getenv("EG_TEST_PROBE_ERROR");
  static int path_reads;
  const int call = pid == 424242 ? ++path_reads : 0;
  if (is_mode("ARGS_RENAMED_PATH_EACCES") && call == 2) {
    errno = EACCES;
    return 0;
  }
  if ((is_mode("ARGS_RENAMED_EXEC_CHILD") && pid == 424242 && call >= 3) ||
      (is_renamed_nonmatch() && pid == 424242 && call >= 2)) {
    const char child_path[] = "/stub/SpringBoard";
    if (size >= sizeof child_path) {
      memcpy(buffer, child_path, sizeof child_path);
      return (int)sizeof child_path;
    }
    errno = ENOMEM;
    return 0;
  }
  const char path[] = "/stub/launchd_sim";
  if (failure && (strncmp(failure, "ARGS_", 5) == 0 || strcmp(failure, "PRE_EXEC_CHILD") == 0) &&
      size >= sizeof path) {
    memcpy(buffer, path, sizeof path);
    return (int)sizeof path;
  }
  errno = ENOENT;
  return 0;
}

int sysctlbyname(const char *name, void *out, size_t *out_size, void *input, size_t input_size) {
  (void)input;
  (void)input_size;
  if (strcmp(name, "kern.argmax") != 0 || *out_size != sizeof(int)) {
    errno = EINVAL;
    return -1;
  }
  *(int *)out = 2 * 1024 * 1024;
  return 0;
}

int sysctl(int *name, unsigned int length, void *out, size_t *out_size, void *input, size_t input_size) {
  (void)input;
  (void)input_size;
  static int procargs_calls;
  if (length != 3 || name[0] != CTL_KERN || name[1] != KERN_PROCARGS2) {
    errno = EINVAL;
    return -1;
  }
  procargs_calls++;
  if (is_mode("PRE_EXEC_CHILD")) {
    if (name[2] == 424242) {
      errno = EINVAL;
      return -1;
    }
    return write_procargs(out, out_size, getenv("EG_TEST_PROBE_UDID"));
  }
  if (is_mode("ARGS_RENAMED_EXEC_CHILD")) {
    static int child_procargs_calls;
    if (name[2] == 424242) {
      errno = ++child_procargs_calls == 1 ? EINVAL : EACCES;
      return -1;
    }
    return write_procargs(out, out_size, getenv("EG_TEST_PROBE_UDID"));
  }
  if (is_renamed_nonmatch()) {
    if (name[2] == 424242) {
      return write_procargs(out, out_size, "00000000-0000-4000-8000-000000000000");
    }
    return write_procargs(out, out_size, getenv("EG_TEST_PROBE_UDID"));
  }
  if (is_mode("ARGS_TRANSIENT_EINVAL") || is_mode("ARGS_REUSED_PID_EINVAL") ||
      is_mode("ARGS_CHANGED_COMM_EINVAL")) {
    if (procargs_calls == 1) {
      errno = EINVAL;
      return -1;
    }
    return write_procargs(out, out_size, getenv("EG_TEST_PROBE_UDID"));
  }
  if (is_mode("ARGS_RETRY_REUSED_NONMATCH")) {
    if (procargs_calls == 1) {
      errno = EINVAL;
      return -1;
    }
    return write_procargs(out, out_size, "00000000-0000-4000-8000-000000000000");
  }
  if (is_mode("ARGS_NONMATCH_EXITED") || is_mode("ARGS_NONMATCH_CHANGED_COMM_SAME_PATH")) {
    return write_procargs(out, out_size, "00000000-0000-4000-8000-000000000000");
  }
  if (is_mode("ARGS_MATCH_EXITED") || is_mode("ARGS_MATCH_CHANGED_COMM")) {
    return write_procargs(out, out_size, getenv("EG_TEST_PROBE_UDID"));
  }
  if (is_mode("ARGS_EINVAL_LAST_RETRY")) {
    if (procargs_calls < 11) {
      errno = EINVAL;
      return -1;
    }
    return write_procargs(out, out_size, getenv("EG_TEST_PROBE_UDID"));
  }
  if (is_mode("ARGS_EINVAL_PAST_BUDGET")) {
    if (procargs_calls <= 11) {
      errno = EINVAL;
      return -1;
    }
    return write_procargs(out, out_size, getenv("EG_TEST_PROBE_UDID"));
  }
  if (is_mode("ARGS_EXITED") || is_mode("ARGS_EXITED_ON_RETRY_EINVAL") ||
      is_mode("ARGS_PERSISTENT_EINVAL")) {
    errno = EINVAL;
    return -1;
  }
  if (is_mode("ARGS_UNREADABLE") && procargs_calls > 1) {
    return write_procargs(out, out_size, getenv("EG_TEST_PROBE_UDID"));
  }
  errno = EACCES;
  return -1;
}

// Deterministic visibility failures for the real probe's process enumeration.
#include <errno.h>
#include <libproc.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/sysctl.h>
#include <unistd.h>

int proc_listpids(uint32_t type, uint32_t uid, void *buffer, int bytes) {
  if (type != PROC_UID_ONLY || uid != getuid()) {
    fprintf(stderr, "probe must enumerate only its own UID\n");
    errno = EINVAL;
    return -1;
  }
  if (!buffer) return (int)sizeof(int);
  if (bytes < (int)sizeof(int)) return -1;
  *(int *)buffer = 424242;
  return (int)sizeof(int);
}

int proc_pidinfo(int pid, int flavor, uint64_t argument, void *buffer, int bytes) {
  (void)flavor; (void)argument;
  const char *failure = getenv("EG_TEST_PROBE_ERROR");
  static int identity_reads;
  int is_args_test = failure && strncmp(failure, "ARGS_", 5) == 0;
  if (is_args_test && identity_reads++ > 0 && strcmp(failure, "ARGS_EXITED") == 0) {
    errno = ESRCH;
    return 0;
  }
  if (failure && (strstr(failure, "PATH") || is_args_test)) {
    if (bytes != (int)sizeof(struct proc_bsdinfo)) return 0;
    struct proc_bsdinfo *info = buffer;
    memset(info, 0, sizeof *info);
    info->pbi_pid = (uint32_t)pid;
    info->pbi_uid = getuid();
    info->pbi_start_tvsec = 1720000000;
    if (strcmp(failure, "ARGS_EINVAL_REUSED") == 0 && identity_reads > 1)
      info->pbi_start_tvsec++;
    strcpy(info->pbi_comm, (is_args_test || strcmp(failure, "CANDIDATE_PATH") == 0) ? "launchd_sim" : "unrelated");
    return bytes;
  }
  errno = failure && strcmp(failure, "ESRCH") == 0 ? ESRCH : EPERM;
  return 0;
}

int proc_pidpath(int pid, void *buffer, uint32_t size) {
  (void)pid;
  const char *failure = getenv("EG_TEST_PROBE_ERROR");
  const char path[] = "/stub/launchd_sim";
  if (failure && strncmp(failure, "ARGS_", 5) == 0 && size >= sizeof path) {
    memcpy(buffer, path, sizeof path);
    return (int)sizeof path;
  }
  errno = ENOENT;
  return 0;
}

int sysctlbyname(const char *name, void *out, size_t *out_size, void *input, size_t input_size) {
  (void)input; (void)input_size;
  if (strcmp(name, "kern.argmax") != 0 || *out_size != sizeof(int)) {
    errno = EINVAL;
    return -1;
  }
  *(int *)out = 2 * 1024 * 1024;
  return 0;
}

int sysctl(int *name, unsigned int length, void *out, size_t *out_size, void *input, size_t input_size) {
  (void)input; (void)input_size;
  if (length != 3 || name[0] != CTL_KERN || name[1] != KERN_PROCARGS2) {
    errno = EINVAL;
    return -1;
  }
  const char *failure = getenv("EG_TEST_PROBE_ERROR");
  static int argument_reads;
  if (failure && strcmp(failure, "ARGS_EINVAL_ONCE") == 0 && argument_reads++ > 0) {
    const int argc = 2;
    const char args[] = "/stub/launchd_sim\0\0launchd_sim\0"
                        "/Devices/11111111-1111-4111-8111-111111111111/data/var/run/launchd_bootstrap.plist";
    if (*out_size < sizeof argc + sizeof args) { errno = ENOMEM; return -1; }
    memcpy(out, &argc, sizeof argc);
    memcpy((char *)out + sizeof argc, args, sizeof args);
    *out_size = sizeof argc + sizeof args;
    return 0;
  }
  errno = failure && strncmp(failure, "ARGS_EINVAL_", 12) == 0 ? EINVAL : EACCES;
  return -1;
}

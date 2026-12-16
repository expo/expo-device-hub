import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const source = join(import.meta.dir, "../../Sources/ServeSimEgressGuard");
const work = mkdtempSync(join(tmpdir(), "serve-sim-egress-native-"));
const control = join(work, "serve-sim-egress-control");
const probe = join(work, "serve-sim-egress-boot-identity");
const visibilityProbe = join(work, "probe-visibility");
const batchProbe = join(work, "sendmsg-x-probe");
const hostGuard = join(work, "host-guard.dylib");
const uid = randomUUID().toUpperCase();
const run = (path: string, args: string[], env = process.env) =>
  execFileSync(path, args, {
    encoding: "utf8",
    timeout: 20_000,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

beforeAll(() => {
  run("bash", [join(source, "build.sh"), work]);
  const flags = ["-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", "-Wconversion", "-Wshadow"];
  run("clang", [
    ...flags,
    "-dynamiclib",
    "-DSERVE_SIM_EGRESS_HOST_TEST",
    "-DSERVE_SIM_EGRESS_TEST_REMOTE_LOOPBACK",
    join(source, "egress-guard.c"),
    join(source, "policy.c"),
    "-o",
    hostGuard,
  ]);
  run("clang", [...flags, join(source, "tests/sendmsg-x-test.c"), "-o", batchProbe]);
  run("xcrun", [
    "--sdk",
    "macosx",
    "clang",
    ...flags,
    "-Dproc_listpids=eg_test_listpids",
    "-Dproc_pidinfo=eg_test_pidinfo",
    "-Dproc_pidpath=eg_test_pidpath",
    "-Dsysctlbyname=eg_test_sysctlbyname",
    "-Dsysctl=eg_test_sysctl",
    join(source, "boot-identity.c"),
    join(source, "tests/probe-visibility.c"),
    "-lproc",
    "-o",
    visibilityProbe,
  ]);
}, 30_000);
afterAll(() => rmSync(work, { recursive: true, force: true }));

test("real controller preserves the page and immutable warmup policy", () => {
  const page = join(work, "policy");
  const command = (...args: string[]) => JSON.parse(run(control, args));
  expect(command("create", page, "passthrough")).toEqual({
    publishedGeneration: 1,
    policy: "passthrough",
    warmupPolicy: "passthrough",
  });
  const inode = statSync(page).ino;
  expect(command("set", page, "block")).toEqual({
    publishedGeneration: 2,
    policy: "block",
    warmupPolicy: "passthrough",
  });
  expect(command("status", page).publishedGeneration).toBe(2);
  expect(command("set", page, "passthrough").publishedGeneration).toBe(3);
  expect(statSync(page).ino).toBe(inode);
});

test("real host probe reports no boot for an unused UUID without requiring root", () => {
  expect(run(probe, [uid]).trim()).toBe("null");
});

test("probe skips disappeared own-user processes but rejects unknown visibility", () => {
  expect(run(visibilityProbe, [uid], { ...process.env, EG_TEST_PROBE_ERROR: "ESRCH" }).trim()).toBe(
    "null",
  );
  let failure: unknown;
  try {
    run(visibilityProbe, [uid], { ...process.env, EG_TEST_PROBE_ERROR: "EPERM" });
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeDefined();
  expect(String((failure as { stderr: string }).stderr)).toContain("424242");
  expect(String((failure as { stderr: string }).stderr)).toContain("Operation not permitted");
});

test("sendmsg_x checks every destination before submitting a batch", () => {
  const page = join(work, "batch-policy");
  run(control, ["create", page, "passthrough"]);
  expect(
    run(batchProbe, [page], {
      ...process.env,
      DYLD_INSERT_LIBRARIES: hostGuard,
      SERVE_SIM_EGRESS_POLICY_FILE: page,
    }),
  ).toContain("pointer faults passed");
});

test("probe ignores unrelated unavailable paths but rejects an unreadable Simulator candidate", () => {
  expect(
    run(visibilityProbe, [uid], { ...process.env, EG_TEST_PROBE_ERROR: "UNRELATED_PATH" }).trim(),
  ).toBe("null");
  expect(() =>
    run(visibilityProbe, [uid], { ...process.env, EG_TEST_PROBE_ERROR: "CANDIDATE_PATH" }),
  ).toThrow();
});

test("probe skips a Simulator that exits during the argument read", () => {
  for (const mode of ["ARGS_EXITED", "ARGS_EXITED_EACCES"]) {
    expect(run(visibilityProbe, [uid], { ...process.env, EG_TEST_PROBE_ERROR: mode }).trim()).toBe(
      "null",
    );
  }
});

test("probe preserves the argument read error when candidate identity remains visible", () => {
  let failure: unknown;
  try {
    run(visibilityProbe, [uid], {
      ...process.env,
      EG_TEST_PROBE_ERROR: "ARGS_UNREADABLE",
      EG_TEST_PROBE_UDID: uid,
    });
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeDefined();
  expect(String((failure as { stderr: string }).stderr)).toContain("Permission denied");
});

test("probe skips pre-exec posix_spawn children of launchd_sim and finds the Simulator boot", () => {
  const result = JSON.parse(
    run(visibilityProbe, [uid], {
      ...process.env,
      EG_TEST_PROBE_ERROR: "PRE_EXEC_CHILD",
      EG_TEST_PROBE_UDID: uid,
    }),
  );
  expect(result).toEqual({ pid: 424243, startedAt: "1000:100" });
});

test("probe retries transient EINVAL on a live launchd_sim candidate while identity holds", () => {
  const result = JSON.parse(
    run(visibilityProbe, [uid], {
      ...process.env,
      EG_TEST_PROBE_ERROR: "ARGS_TRANSIENT_EINVAL",
      EG_TEST_PROBE_UDID: uid,
    }),
  );
  expect(result).toEqual({ pid: 424242, startedAt: "1000:100" });
});

test("probe rejects persistent EINVAL or a changed process identity on argument read", () => {
  for (const mode of [
    "ARGS_PERSISTENT_EINVAL",
    "ARGS_REUSED_PID_EINVAL",
    "ARGS_EINVAL_PAST_BUDGET",
    "ARGS_CHANGED_COMM_EINVAL",
  ]) {
    let failure: unknown;
    try {
      run(visibilityProbe, [uid], {
        ...process.env,
        EG_TEST_PROBE_ERROR: mode,
        EG_TEST_PROBE_UDID: uid,
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeDefined();
    expect(String((failure as { stderr: string }).stderr)).toContain("424242");
    expect(String((failure as { stderr: string }).stderr)).toContain("Invalid argument");
  }
});

test("probe succeeds on the last EINVAL retry and skips a candidate that exits on retry", () => {
  const result = JSON.parse(
    run(visibilityProbe, [uid], {
      ...process.env,
      EG_TEST_PROBE_ERROR: "ARGS_EINVAL_LAST_RETRY",
      EG_TEST_PROBE_UDID: uid,
    }),
  );
  expect(result).toEqual({ pid: 424242, startedAt: "1000:100" });
  expect(
    run(visibilityProbe, [uid], {
      ...process.env,
      EG_TEST_PROBE_ERROR: "ARGS_EXITED_ON_RETRY_EINVAL",
      EG_TEST_PROBE_UDID: uid,
    }).trim(),
  ).toBe("null");
});

test("probe skips a renamed exec child once its path leaves launchd_sim", () => {
  for (const mode of ["ARGS_RENAMED_EXEC_CHILD", "ARGS_RENAMED_NONMATCH"]) {
    const result = JSON.parse(
      run(visibilityProbe, [uid], {
        ...process.env,
        EG_TEST_PROBE_ERROR: mode,
        EG_TEST_PROBE_UDID: uid,
      }),
    );
    expect(result).toEqual({ pid: 424243, startedAt: "1000:100" });
  }
});

test("probe rejects a renamed child when its path or identity cannot be confirmed", () => {
  for (const [mode, diagnostic] of [
    ["ARGS_RENAMED_PATH_EACCES", "read process path for process 424242: Permission denied"],
    [
      "ARGS_RENAMED_PATH_REUSED_PID",
      "cannot confirm Simulator boot candidate identity for process 424242",
    ],
  ] as const) {
    expect(() =>
      run(visibilityProbe, [uid], {
        ...process.env,
        EG_TEST_PROBE_ERROR: mode,
        EG_TEST_PROBE_UDID: uid,
        LC_ALL: "C",
      }),
    ).toThrow(diagnostic);
  }
});

test("probe enforces post-read identity checks on matching and nonmatching argument reads", () => {
  expect(
    run(visibilityProbe, [uid], {
      ...process.env,
      EG_TEST_PROBE_ERROR: "ARGS_NONMATCH_EXITED",
      EG_TEST_PROBE_UDID: uid,
    }).trim(),
  ).toBe("null");
  for (const [mode, extra] of [
    ["ARGS_RETRY_REUSED_NONMATCH", "cannot confirm Simulator boot candidate identity"],
    ["ARGS_NONMATCH_CHANGED_COMM_SAME_PATH", "cannot confirm Simulator boot candidate identity"],
    ["ARGS_MATCH_EXITED", "No such process"],
    ["ARGS_MATCH_CHANGED_COMM", "cannot confirm Simulator boot candidate identity"],
  ] as const) {
    let failure: unknown;
    try {
      run(visibilityProbe, [uid], {
        ...process.env,
        EG_TEST_PROBE_ERROR: mode,
        EG_TEST_PROBE_UDID: uid,
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeDefined();
    const stderr = String((failure as { stderr: string }).stderr);
    expect(stderr).toContain("424242");
    expect(stderr).toContain("cannot confirm Simulator boot candidate identity");
    expect(stderr).toContain(extra);
  }
});

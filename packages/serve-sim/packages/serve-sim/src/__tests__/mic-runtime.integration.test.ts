import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { randomUUID } from "crypto";
import { existsSync, rmSync } from "fs";

import { locateMicHelper } from "../capabilities/mic/assets";
import {
  micHelperSocketFile,
  readMicHelperPid,
  sendMicHelperCommand,
} from "../capabilities/mic/helper";
import {
  ensureMicHelperWithSource,
  MIC_HELPER_REVISION,
  micShmNameForUdid,
  stopExistingMicHelper,
} from "../capabilities/mic/runtime";
import { hasProcessExited } from "../process-utils";
import { pollUntil, useTempStateDir, waitFor } from "./helpers";

// These tests run serve-sim's host side against the real SimMicHelper. Build it first with
// `bash Sources/SimMicHelper/build.sh`; without the binary the suite skips.
const helperBin = locateMicHelper();
const describeIfBuilt = helperBin ? describe : describe.skip;

const TOKEN = /^[0-9a-f]{16}-\d+$/;

// The helper's owner lock, "<user temp dir>serve-sim-mic<ring name, other than [A-Za-z0-9.-] as _>.lock".
// It stays after the helper exits, and each test ring has its own name.
let userTempDir: string | undefined;
function ownerLockPath(shmName: string): string {
  userTempDir ??= spawnSync("getconf", ["DARWIN_USER_TEMP_DIR"], {
    encoding: "utf8",
  }).stdout.trim();
  return `${userTempDir}serve-sim-mic${shmName.replace(/[^A-Za-z0-9.-]/g, "_")}.lock`;
}

describeIfBuilt("mic helper lifecycle with the real SimMicHelper", () => {
  const states: ReturnType<typeof useTempStateDir>[] = [];
  const started = new Set<number>();
  const udids = new Set<string>();

  function newDevice(): string {
    const udid = randomUUID().toUpperCase();
    udids.add(udid);
    return udid;
  }
  /** A state directory of its own, as for another serve-sim on the same Mac. */
  function newStateDir(): void {
    states.push(useTempStateDir());
  }
  async function ensure(
    opts: Parameters<typeof ensureMicHelperWithSource>[0],
    deps?: Parameters<typeof ensureMicHelperWithSource>[1],
  ) {
    const result = await ensureMicHelperWithSource(opts, deps);
    if (result.spawnedPid !== null) started.add(result.spawnedPid);
    return result;
  }

  afterEach(async () => {
    // Only the helpers that these tests started get a signal.
    for (const pid of started) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    await pollUntil(() => [...started].every((pid) => hasProcessExited(pid)), 5_000);
    started.clear();
    for (const udid of udids) {
      rmSync(micHelperSocketFile(udid), { force: true });
      rmSync(ownerLockPath(micShmNameForUdid(udid)), { force: true });
    }
    udids.clear();
    for (const state of states.reverse()) state.restore();
    states.length = 0;
  });

  test("a new helper is ready by its own PID, and each stream enable gives its committed token", async () => {
    newStateDir();
    const udid = newDevice();

    const first = await ensure({ udid, source: { kind: "stream" }, forceBuild: false });
    expect(first.shmName).toBe(micShmNameForUdid(udid));
    expect(first.spawnedPid).not.toBeNull();
    expect(readMicHelperPid(udid)).toBe(first.spawnedPid);
    const status = await sendMicHelperCommand(udid, { action: "status" });
    expect(status).toMatchObject({
      ok: true,
      pid: first.spawnedPid!,
      helperRevision: MIC_HELPER_REVISION,
      source: "stream",
    });
    expect(first.streamSelection).toMatch(TOKEN);
    expect(first.streamSelection).toBe(status.streamSelection!);
    expect(first.streamSelection!.startsWith(`${status.helperInstance}-`)).toBe(true);

    // The helper is reused. A second enable makes a new selection and gets that token.
    const second = await ensure({ udid, source: { kind: "stream" }, forceBuild: false });
    expect(second.spawnedPid).toBeNull();
    expect(second.streamSelection).toMatch(TOKEN);
    expect(second.streamSelection).not.toBe(first.streamSelection);
    expect((await sendMicHelperCommand(udid, { action: "status" })).streamSelection).toBe(
      second.streamSelection,
    );

    // `ps` shows this device's ring in the helper's arguments, so the stop finds it.
    stopExistingMicHelper(udid);
    expect(hasProcessExited(first.spawnedPid!)).toBe(true);
    expect(readMicHelperPid(udid)).toBeNull();
  }, 30_000);

  test("exit status 3: a live helper of another serve-sim is adopted, and a forced build replaces it", async () => {
    const udid = newDevice();
    newStateDir();
    const owner = await ensure({ udid, source: { kind: "silence" }, forceBuild: false });
    const ownerPid = owner.spawnedPid!;

    // Another serve-sim: its state directory has no pid file for the device.
    newStateDir();
    expect(readMicHelperPid(udid)).toBeNull();
    const adopted = await ensure({ udid, source: { kind: "stream" }, forceBuild: false });
    expect(adopted.spawnedPid).toBeNull();
    expect(adopted.previousFeed).toEqual({ kind: "silence" });
    expect(adopted.streamSelection).toMatch(TOKEN);
    expect(readMicHelperPid(udid)).toBe(ownerPid);
    expect(hasProcessExited(ownerPid)).toBe(false);
    expect(await sendMicHelperCommand(udid, { action: "status" })).toMatchObject({
      pid: ownerPid,
      source: "stream",
      streamSelection: adopted.streamSelection,
    });

    // A third serve-sim with a forced build: the owner gets `shutdown`, and a new helper starts.
    newStateDir();
    const replaced = await ensure(
      { udid, source: { kind: "silence" }, forceBuild: true },
      { buildHelper: () => helperBin! },
    );
    expect(replaced.spawnedPid).not.toBeNull();
    expect(replaced.spawnedPid).not.toBe(ownerPid);
    expect(hasProcessExited(ownerPid)).toBe(true);
    expect(readMicHelperPid(udid)).toBe(replaced.spawnedPid);
    expect(await sendMicHelperCommand(udid, { action: "status" })).toMatchObject({
      pid: replaced.spawnedPid!,
      source: "silence",
    });
  }, 30_000);

  test("the socket of a killed helper stays for the next helper to replace", async () => {
    newStateDir();
    const udid = newDevice();
    const first = await ensure({ udid, source: { kind: "silence" }, forceBuild: false });
    process.kill(first.spawnedPid!, "SIGKILL");
    await waitFor(() => hasProcessExited(first.spawnedPid!), { timeoutMs: 5_000 });
    // A killed helper leaves its socket file. serve-sim does not remove it.
    expect(existsSync(micHelperSocketFile(udid))).toBe(true);

    const second = await ensure({ udid, source: { kind: "silence" }, forceBuild: false });
    expect(second.spawnedPid).not.toBeNull();
    expect(second.spawnedPid).not.toBe(first.spawnedPid);
    expect(readMicHelperPid(udid)).toBe(second.spawnedPid);
    expect((await sendMicHelperCommand(udid, { action: "status" })).pid).toBe(second.spawnedPid!);
  }, 30_000);
});

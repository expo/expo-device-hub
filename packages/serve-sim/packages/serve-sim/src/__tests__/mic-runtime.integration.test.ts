import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "child_process";
import { randomUUID } from "crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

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
  spawnMicHelper,
  stopExistingMicHelper,
  type EnsureMicHelperDeps,
} from "../capabilities/mic/runtime";
import { writeLaunchState } from "../capabilities/runtime/state";
import { hasProcessExited, sleepSync } from "../process-utils";
import { pollUntil, useTempStateDir, waitFor } from "./helpers";

// These tests run serve-sim's host side against the real SimMicHelper. Build it first with
// `bash Sources/SimMicHelper/build.sh`; without the binary the suite skips.
const helperBin = locateMicHelper();
const describeIfBuilt = helperBin ? describe : describe.skip;

const HELPER_BUILD_SH = join(import.meta.dir, "../../Sources/SimMicHelper/build.sh");
// SIMMIC_EXIT_OWNED in SimMicHelper/main.m.
const EXIT_OWNED = 3;

const TOKEN = /^[0-9a-f]{16}-\d+$/;

/** One second of silence: 48 kHz, mono, 16-bit PCM. */
function writeSilentWav(path: string): void {
  const dataBytes = 48000 * 2;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write("WAVEfmt ", 8, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(48000, 24);
  wav.writeUInt32LE(48000 * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(dataBytes, 40);
  writeFileSync(path, wav);
}

/** The real spawn. `onOwned` runs once, when a new helper has exited with status 3. */
function spawnAndTellWhenOwned(onOwned: () => void): EnsureMicHelperDeps["spawnHelper"] {
  let told = false;
  return (args) => {
    const helper = spawnMicHelper(args);
    return {
      ...helper,
      exitStatus: () => {
        const status = helper.exitStatus();
        if (status === EXIT_OWNED && !told) {
          told = true;
          onOwned();
        }
        return status;
      },
    };
  };
}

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
  let dir: string;
  let clip: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "serve-sim-mic-runtime-"));
    clip = join(dir, "clip.wav");
    writeSilentWav(clip);
  });
  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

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

  // The owner has the ring and the lock before it has the socket. A first file can take most of
  // the helper's 2000 ms switch deadline, so the owner must get more than that to answer.
  test("exit status 3: an owner that still prepares its first file is adopted when its socket opens", async () => {
    const hookDir = join(dir, "hooks");
    const built = spawnSync("bash", [HELPER_BUILD_SH, hookDir], {
      encoding: "utf8",
      timeout: 120_000,
      env: { ...process.env, SIMMIC_HELPER_TEST_HOOKS: "1" },
    });
    expect(built.status, `${built.stdout}${built.stderr}`).toBe(0);
    // The test build waits 1500 ms before it opens this file (`prep-delay-<n>ms`).
    const slowFile = join(dir, "prep-delay-1500ms-startup.wav");
    writeSilentWav(slowFile);

    const udid = newDevice();
    const shmName = micShmNameForUdid(udid);
    const owner = spawn(
      join(hookDir, "serve-sim-mic-helper"),
      [
        "--shm",
        shmName,
        "--socket",
        micHelperSocketFile(udid),
        "--source",
        "file",
        "--arg",
        slowFile,
      ],
      { stdio: "ignore" },
    );
    started.add(owner.pid!);
    await waitFor(() => existsSync(ownerLockPath(shmName)), { timeoutMs: 5_000, intervalMs: 10 });
    expect(existsSync(micHelperSocketFile(udid))).toBe(false);

    // Another serve-sim, with the release helper and the default waits.
    newStateDir();
    let spawned = 0;
    const adopted = await ensure(
      { udid, source: { kind: "silence" }, forceBuild: false },
      {
        spawnHelper: (args) => {
          spawned++;
          return spawnMicHelper(args);
        },
      },
    );
    // One wait covers the owner's start. A second helper is only for an owner that is gone.
    expect(spawned).toBe(1);
    expect(adopted).toEqual({
      shmName,
      spawnedPid: null,
      previousFeed: { kind: "file", arg: slowFile, loop: false },
    });
    expect(readMicHelperPid(udid)).toBe(owner.pid!);
    expect(await sendMicHelperCommand(udid, { action: "status" })).toMatchObject({
      pid: owner.pid!,
      source: "silence",
    });
  }, 150_000);

  test("exit status 3: an owner that exits before it is asked is not an owner, and a new helper starts", async () => {
    const udid = newDevice();
    newStateDir();
    const ownerPid = (await ensure({ udid, source: { kind: "silence" }, forceBuild: false }))
      .spawnedPid!;

    newStateDir();
    const result = await ensure(
      { udid, source: { kind: "silence" }, forceBuild: false },
      {
        // The owner is killed after the new helper found it, and before serve-sim asks it.
        spawnHelper: spawnAndTellWhenOwned(() => {
          process.kill(ownerPid, "SIGKILL");
          while (!hasProcessExited(ownerPid)) sleepSync(10);
        }),
        ownerReplyTimeoutMs: 300,
      },
    );
    expect(result.spawnedPid).not.toBeNull();
    expect(result.spawnedPid).not.toBe(ownerPid);
    expect(readMicHelperPid(udid)).toBe(result.spawnedPid);
    expect((await sendMicHelperCommand(udid, { action: "status" })).pid).toBe(result.spawnedPid!);
  }, 30_000);

  test.each([
    ["default arming", null],
    ["an explicit source", { kind: "stream" } as const],
  ])(
    "exit status 3: an owner that exits after its reply is not adopted, and its PID is not recorded (%s)",
    async (_name, source) => {
      const udid = newDevice();
      newStateDir();
      const ownerPid = (await ensure({ udid, source: { kind: "silence" }, forceBuild: false }))
        .spawnedPid!;

      newStateDir();
      let owned = false;
      let stopped = false;
      const result = await ensure(
        { udid, source, forceBuild: false },
        {
          spawnHelper: spawnAndTellWhenOwned(() => {
            owned = true;
          }),
          // The owner answers the first request after the new helper's exit, and then exits, as
          // when its own serve-sim stops it.
          sendCommand: async (id, command) => {
            const reply = await sendMicHelperCommand(id, command);
            if (owned && !stopped) {
              stopped = true;
              expect(reply.pid).toBe(ownerPid);
              process.kill(ownerPid, "SIGTERM");
              await waitFor(() => hasProcessExited(ownerPid), { timeoutMs: 5_000, intervalMs: 10 });
            }
            return reply;
          },
        },
      );
      expect(stopped).toBe(true);
      expect(result.spawnedPid).not.toBeNull();
      expect(result.spawnedPid).not.toBe(ownerPid);
      expect(readMicHelperPid(udid)).toBe(result.spawnedPid);
      const status = await sendMicHelperCommand(udid, { action: "status" });
      expect(status.pid).toBe(result.spawnedPid!);
      expect(status.source).toBe(source?.kind ?? "silence");
      if (source) expect(result.streamSelection).toBe(status.streamSelection!);
    },
    30_000,
  );

  // The launch state is the real file of this state directory, launch-<UDID>.json, and
  // serve-sim reads it with no stand-in.
  test("default arming keeps the file feed of a live session and of a standalone enable, and resets the feed of an exited session", async () => {
    const exitedSession = spawnSync("/usr/bin/true").pid;
    expect(hasProcessExited(exitedSession)).toBe(true);
    const cases: [ownerPids: number[], feedAfterArming: string][] = [
      [[process.pid], "file"],
      [[], "file"],
      [[exitedSession], "silence"],
    ];
    for (const [ownerPids, feedAfterArming] of cases) {
      const state = useTempStateDir();
      states.push(state);
      const udid = newDevice();
      const file = { kind: "file", arg: clip, loop: true } as const;
      const first = await ensure({ udid, source: file, forceBuild: false });
      writeLaunchState(udid, {
        launchArgs: [],
        capabilities: {
          mic: {
            name: "mic",
            dylib: "/stub/libSimMicInjector.dylib",
            scope: "userApps",
            loadPhase: "startup",
            bundleId: null,
            ownerPids,
          },
        },
      });
      expect(existsSync(join(state.dir, `launch-${udid}.json`))).toBe(true);

      expect(await ensure({ udid, source: null, forceBuild: false })).toEqual({
        shmName: micShmNameForUdid(udid),
        spawnedPid: null,
      });
      const status = await sendMicHelperCommand(udid, { action: "status" });
      expect(status.pid).toBe(first.spawnedPid!);
      expect([ownerPids, status.source]).toEqual([ownerPids, feedAfterArming]);
    }
  }, 30_000);
});

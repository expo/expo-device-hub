import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "child_process";
import { randomUUID } from "crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { createServer } from "net";
import { tmpdir } from "os";
import { join } from "path";

import { locateMicHelper } from "../capabilities/mic/assets";
import {
  isMicHelperConnectionClosedError,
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
  type ResolvedMicSource,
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

  /** The test build of the helper (SIMMIC_HELPER_TEST_HOOKS=1), built once for this file. */
  let hookHelper: string | undefined;
  function buildHookHelper(): string {
    if (hookHelper) return hookHelper;
    const hookDir = join(dir, "hooks");
    const built = spawnSync("bash", [HELPER_BUILD_SH, hookDir], {
      encoding: "utf8",
      timeout: 120_000,
      env: { ...process.env, SIMMIC_HELPER_TEST_HOOKS: "1" },
    });
    expect(built.status, `${built.stdout}${built.stderr}`).toBe(0);
    hookHelper = join(hookDir, "serve-sim-mic-helper");
    return hookHelper;
  }
  /** Starts a helper as another serve-sim would, and waits until it answers. */
  async function startOwner(
    helper: string,
    udid: string,
    env: Record<string, string> = {},
  ): Promise<number> {
    const owner = spawn(
      helper,
      [
        "--shm",
        micShmNameForUdid(udid),
        "--socket",
        micHelperSocketFile(udid),
        "--source",
        "silence",
      ],
      { stdio: "ignore", env: { ...process.env, ...env } },
    );
    const pid = owner.pid!;
    started.add(pid);
    await waitFor(
      () =>
        sendMicHelperCommand(udid, { action: "status" }).then(
          (status) => status.pid === pid,
          () => false,
        ),
      { timeoutMs: 5_000, intervalMs: 20 },
    );
    return pid;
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
    const hookHelperBin = buildHookHelper();
    // The test build waits 1500 ms before it opens this file (`prep-delay-<n>ms`).
    const slowFile = join(dir, "prep-delay-1500ms-startup.wav");
    writeSilentWav(slowFile);

    const udid = newDevice();
    const shmName = micShmNameForUdid(udid);
    const owner = spawn(
      hookHelperBin,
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

  // The owner's own serve-sim stops it (SIGTERM) while the owner has the `switch` of this enable.
  // The owner exits with the request not answered, so the connection closes with no reply. The
  // test build keeps the request open for longer than the 100 ms before the signal.
  test.each([
    ["while it prepares the file", "file", {}],
    ["after the commit, before the reply", "stream", { SIMMIC_TEST_REPLY_DELAY_MS: "400" }],
  ] as const)(
    "exit status 3: an owner that exits during the switch closes the connection, and a new helper starts (%s)",
    async (_name, kind, ownerEnv) => {
      // The test build waits 500 ms before it opens this file (`prep-delay-<n>ms`).
      const slowFile = join(dir, "prep-delay-500ms-switch.wav");
      writeSilentWav(slowFile);
      const source: ResolvedMicSource =
        kind === "file" ? { kind, arg: slowFile, loop: false } : { kind };

      const udid = newDevice();
      const ownerPid = await startOwner(buildHookHelper(), udid, ownerEnv);

      // Another serve-sim, with the release helper.
      newStateDir();
      let spawned = 0;
      let signalled = false;
      const switchFailures: unknown[] = [];
      const result = await ensure(
        { udid, source, forceBuild: false },
        {
          spawnHelper: (args) => {
            spawned++;
            return spawnMicHelper(args);
          },
          sendCommand: async (id, command) => {
            const isSwitch = (command as { action?: string }).action === "switch";
            if (isSwitch && !signalled) {
              signalled = true;
              setTimeout(() => process.kill(ownerPid, "SIGTERM"), 100);
            }
            try {
              return await sendMicHelperCommand(id, command);
            } catch (error) {
              if (isSwitch) switchFailures.push(error);
              throw error;
            }
          },
        },
      );
      // The owner got the switch and closed the connection. That is not a failed enable.
      expect(switchFailures).toHaveLength(1);
      expect(isMicHelperConnectionClosedError(switchFailures[0])).toBe(true);
      expect(hasProcessExited(ownerPid)).toBe(true);
      // One helper that found the owner, and one after the owner was gone.
      expect(spawned).toBe(2);
      expect(result.spawnedPid).not.toBeNull();
      expect(result.spawnedPid).not.toBe(ownerPid);
      expect(readMicHelperPid(udid)).toBe(result.spawnedPid);
      const status = await sendMicHelperCommand(udid, { action: "status" });
      expect(status.pid).toBe(result.spawnedPid!);
      expect(status.source).toBe(kind);
      if (kind === "stream") expect(result.streamSelection).toBe(status.streamSelection!);
    },
    150_000,
  );

  // The owner gets SIGTERM while it has the first `status` request of the wait for the new
  // helper. A file of the test build (`worker-stall-<n>ms`) keeps the owner from an answer for
  // 450 ms. At its exit, the owner sends the reply or closes the connection with no reply: the
  // second was 2 of 6 runs [observed: 2026-12-15, macOS, the test build of the helper]. So the
  // test repeats the sequence until a connection closes. The enable must succeed each time. The
  // test does not fail when no connection closes in 12 tries (about 7% at that rate), because a
  // required close would make it flaky: the unit tests of the closed connection in
  // mic-runtime.test.ts cover that path every time, and this test checks the real helper's exit.
  test("exit status 3: an owner that exits with the status request of a new helper not answered does not fail the enable", async () => {
    const stallFile = join(dir, "worker-stall-450ms.wav");
    writeSilentWav(stallFile);
    let closedProbes = 0;
    for (let attempt = 0; attempt < 12 && closedProbes === 0; attempt++) {
      const udid = newDevice();
      const ownerPid = await startOwner(buildHookHelper(), udid);
      // The owner cannot answer `status` while the worker of this file starts.
      const stalled = sendMicHelperCommand(udid, {
        action: "switch",
        source: "file",
        arg: stallFile,
      }).catch(() => {});
      await Bun.sleep(50);

      newStateDir();
      let signalled = false;
      const result = await ensure(
        { udid, source: { kind: "silence" }, forceBuild: false },
        {
          sendCommand: async (id, command) => {
            if (!signalled) {
              signalled = true;
              setTimeout(() => process.kill(ownerPid, "SIGTERM"), 50);
            }
            try {
              return await sendMicHelperCommand(id, command);
            } catch (error) {
              if (isMicHelperConnectionClosedError(error)) closedProbes++;
              throw error;
            }
          },
          ownerReplyTimeoutMs: 300,
        },
      );
      await stalled;
      expect(hasProcessExited(ownerPid)).toBe(true);
      expect(result.spawnedPid).not.toBeNull();
      expect(result.spawnedPid).not.toBe(ownerPid);
      expect(readMicHelperPid(udid)).toBe(result.spawnedPid);
      expect((await sendMicHelperCommand(udid, { action: "status" })).pid).toBe(result.spawnedPid!);
    }
  }, 150_000);

  // A live helper also closes a connection with no reply, for example over its client limit. It
  // has the ring and the owner lock, so a closed connection alone must not make serve-sim start
  // another helper. Here a stand-in server closes the connection of the switch, and the owner is
  // the real helper, which lives.
  test("exit status 3: an owner that lives after a closed connection is not replaced, and its PID is not recorded", async () => {
    const udid = newDevice();
    newStateDir();
    const ownerPid = (await ensure({ udid, source: { kind: "silence" }, forceBuild: false }))
      .spawnedPid!;

    const closingUdid = newDevice();
    const closing = createServer((socket) => {
      socket.once("data", () => socket.destroy());
    });
    await new Promise<void>((resolve) => {
      closing.listen(micHelperSocketFile(closingUdid), resolve);
    });
    try {
      newStateDir();
      let spawned = 0;
      const error = await ensure(
        { udid, source: { kind: "stream" }, forceBuild: false },
        {
          spawnHelper: (args) => {
            spawned++;
            return spawnMicHelper(args);
          },
          sendCommand: (id, command) =>
            sendMicHelperCommand(
              (command as { action?: string }).action === "switch" ? closingUdid : id,
              command,
            ),
          closedHelperExitTimeoutMs: 200,
        },
      ).catch((caught: unknown) => caught);
      expect(isMicHelperConnectionClosedError(error)).toBe(true);
      // Only the helper that exited with status 3.
      expect(spawned).toBe(1);
      expect(readMicHelperPid(udid)).toBeNull();
      expect(hasProcessExited(ownerPid)).toBe(false);
      expect(await sendMicHelperCommand(udid, { action: "status" })).toMatchObject({
        pid: ownerPid,
        source: "silence",
      });
    } finally {
      await new Promise<void>((resolve) => {
        closing.close(() => resolve());
      });
    }
  }, 30_000);

  // A forced build asks the owner to stop. The owner's own serve-sim can stop it first.
  test("exit status 3: an owner that exits before the shutdown request counts as stopped, and a new helper starts", async () => {
    const udid = newDevice();
    newStateDir();
    const ownerPid = (await ensure({ udid, source: { kind: "silence" }, forceBuild: false }))
      .spawnedPid!;

    newStateDir();
    let shutdownFailure: unknown;
    const result = await ensure(
      { udid, source: { kind: "silence" }, forceBuild: true },
      {
        buildHelper: () => helperBin!,
        sendCommand: async (id, command) => {
          if ((command as { action?: string }).action !== "shutdown") {
            return sendMicHelperCommand(id, command);
          }
          process.kill(ownerPid, "SIGTERM");
          await waitFor(() => hasProcessExited(ownerPid), { timeoutMs: 5_000, intervalMs: 10 });
          try {
            return await sendMicHelperCommand(id, command);
          } catch (error) {
            shutdownFailure = error;
            throw error;
          }
        },
      },
    );
    expect((shutdownFailure as Error | undefined)?.message).toBe("mic helper socket not found");
    expect(result.spawnedPid).not.toBeNull();
    expect(result.spawnedPid).not.toBe(ownerPid);
    expect(readMicHelperPid(udid)).toBe(result.spawnedPid);
    expect((await sendMicHelperCommand(udid, { action: "status" })).pid).toBe(result.spawnedPid!);
  }, 30_000);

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

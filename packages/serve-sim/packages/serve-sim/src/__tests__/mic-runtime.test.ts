import { describe, expect, spyOn, test } from "bun:test";
import { spawn } from "child_process";
import { randomUUID } from "crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { createServer as createNetServer } from "net";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";

import {
  micHelperPidFile,
  micHelperSocketFile,
  type MicHelperReply,
} from "../capabilities/mic/helper";
import {
  createMicCapability,
  enableMic,
  ensureMicHelperWithSource,
  MIC_HELPER_PROTOCOL,
  MIC_HELPER_REVISION,
  micCapability,
  micShmNameForUdid,
  stopExistingMicHelper,
  type MicRuntimeDeps,
  type ResolvedMicSource,
  type StartedMicHelper,
} from "../capabilities/mic/runtime";
import { hasProcessExited } from "../process-utils";
import { EXIT_1_SHIM, useTempStateDir, withShimsAsync } from "./helpers";

const POSIX_SHM_NAME_MAX = 31;

describe("mic runtime", () => {
  test("micShmNameForUdid produces a deterministic case-insensitive name within the POSIX 31-char limit", () => {
    const udid = "A1B2C3D4-E5F6-4789-ABCD-0123456789EF";
    const name = micShmNameForUdid(udid);
    expect(name).toMatch(/^\/serve-sim-mic-[0-9a-f]{8}$/);
    expect(name.length).toBeLessThanOrEqual(POSIX_SHM_NAME_MAX);
    expect(micShmNameForUdid(udid)).toBe(name);
    expect(micShmNameForUdid(udid.toLowerCase())).toBe(name);
    expect(micShmNameForUdid(randomUUID().toUpperCase())).not.toBe(name);
  });

  test("micCapability declares startup userApps default capability that never builds on default enable", () => {
    expect(micCapability.name).toBe("mic");
    expect(micCapability.defaultEnabled).toBe(true);
    expect(micCapability.scope).toBe("userApps");
    expect(micCapability.loadPhase).toBe("startup");
    expect(micCapability.loadDelayMs).toBe(0);
    expect(micCapability.defaultNeverBuilds).toBe(true);
    expect(typeof micCapability.prebuiltDylib).toBe("function");
  });

  test("stopExistingMicHelper kills a helper that ignores SIGTERM, removes its pid file, and leaves the socket path", async () => {
    const udid = randomUUID().toUpperCase();
    const state = useTempStateDir();
    const helper = spawn(
      "/bin/sh",
      ["-c", 'trap "" TERM; echo ready; while :; do sleep 0.1; done'],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    try {
      await new Promise((resolve) => helper.stdout!.once("data", resolve));
      mkdirSync(dirname(micHelperPidFile(udid)), { recursive: true });
      writeFileSync(micHelperPidFile(udid), String(helper.pid));
      writeFileSync(micHelperSocketFile(udid), "");

      stopExistingMicHelper(udid, () => ({
        comm: "/opt/simmic/serve-sim-mic-helper",
        args: `/opt/simmic/serve-sim-mic-helper --shm ${micShmNameForUdid(udid)} --source silence`,
      }));

      expect(hasProcessExited(helper.pid!)).toBe(true);
      expect(existsSync(micHelperPidFile(udid))).toBe(false);
      // Only a helper removes a socket: the path can belong to a helper of another serve-sim.
      expect(existsSync(micHelperSocketFile(udid))).toBe(true);
    } finally {
      helper.kill("SIGKILL");
      try {
        unlinkSync(micHelperSocketFile(udid));
      } catch {}
      state.restore();
    }
  }, 10_000);

  test.each(["webcam", "microphone", "host", "mic", "none", ""])(
    "rejects unsupported or host-mic source kind %j",
    async (badKind) => {
      const udid = randomUUID().toUpperCase();
      let built = false;
      let ensureCalled = false;
      const capability = createMicCapability({
        locateDylib: () => "/tmp/libSimMicInjector.dylib",
        locateHelper: () => "/tmp/serve-sim-mic-helper",
        assertLoaderBuilt: () => {},
        buildDylib: () => {
          built = true;
          return "/tmp/libSimMicInjector.dylib";
        },
        ensureHelper: async () => {
          ensureCalled = true;
          return { shmName: micShmNameForUdid(udid), spawnedPid: null };
        },
      });

      await expect(
        capability.setEnabled({
          udid,
          bundleId: null,
          options: { kind: badKind },
          enabled: true,
        }),
      ).rejects.toThrow();
      expect(built).toBe(false);
      expect(ensureCalled).toBe(false);
    },
  );

  test("validates file path, non-file arg, and loop option values", async () => {
    const udid = randomUUID().toUpperCase();
    const seen: Parameters<typeof ensureMicHelperWithSource>[0][] = [];
    const capability = createMicCapability({
      locateDylib: () => "/opt/simmic/libSimMicInjector.dylib",
      locateHelper: () => "/opt/simmic/serve-sim-mic-helper",
      assertLoaderBuilt: () => {},
      ensureHelper: async (opts) => {
        seen.push(opts);
        return { shmName: micShmNameForUdid(opts.udid), spawnedPid: null };
      },
    });

    await expect(
      capability.setEnabled({ udid, bundleId: null, options: { kind: "file" }, enabled: true }),
    ).rejects.toThrow('Mic source "file" requires a file path.');
    await expect(
      capability.setEnabled({
        udid,
        bundleId: null,
        options: { kind: "silence", arg: "/tmp/a.wav" },
        enabled: true,
      }),
    ).rejects.toThrow('Mic source "silence" does not accept a file argument.');
    await expect(
      capability.setEnabled({
        udid,
        bundleId: null,
        options: { kind: "stream", arg: "/tmp/a.wav" },
        enabled: true,
      }),
    ).rejects.toThrow('Mic source "stream" does not accept a file argument.');
    await expect(
      capability.setEnabled({
        udid,
        bundleId: null,
        options: { kind: "file", arg: "/tmp/a.wav", loop: "yes" },
        enabled: true,
      }),
    ).rejects.toThrow('Invalid mic loop option "yes"');

    await capability.setEnabled({
      udid,
      bundleId: null,
      options: { kind: "file", arg: "relative/sample.wav", loop: "false" },
      enabled: true,
    });
    expect(seen).toEqual([
      {
        udid,
        source: { kind: "file", arg: resolve("relative/sample.wav"), loop: false },
        forceBuild: false,
      },
    ]);
  });

  test("declines default enable without building when dylib or helper artifact is absent", async () => {
    const udid = randomUUID().toUpperCase();
    for (const [dylib, helper] of [
      [null, null],
      ["/tmp/libSimMicInjector.dylib", null],
      [null, "/tmp/serve-sim-mic-helper"],
    ] as const) {
      let buildCalled = false;
      let ensureCalled = false;
      const capability = createMicCapability({
        locateDylib: () => dylib,
        locateHelper: () => helper,
        assertLoaderBuilt: () => {},
        buildDylib: () => {
          buildCalled = true;
          return "/tmp/libSimMicInjector.dylib";
        },
        ensureHelper: async () => {
          ensureCalled = true;
          return { shmName: micShmNameForUdid(udid), spawnedPid: null };
        },
      });

      const result = await capability.setEnabled({
        udid,
        bundleId: null,
        options: {},
        enabled: true,
      });

      expect(result).toBeNull();
      expect(buildCalled).toBe(false);
      expect(ensureCalled).toBe(false);
    }
  });

  test("enabling parses allowed sources and loop flags and returns SIMMIC_SHM_NAME", async () => {
    const udid = randomUUID().toUpperCase();
    const seen: Parameters<typeof ensureMicHelperWithSource>[0][] = [];
    const capability = createMicCapability({
      locateDylib: () => "/opt/simmic/libSimMicInjector.dylib",
      locateHelper: () => "/opt/simmic/serve-sim-mic-helper",
      assertLoaderBuilt: () => {},
      ensureHelper: async (opts) => {
        seen.push(opts);
        return { shmName: micShmNameForUdid(opts.udid), spawnedPid: null };
      },
    });

    const defaultResult = await capability.setEnabled({
      udid,
      bundleId: null,
      options: {},
      enabled: true,
    });
    expect(defaultResult).toEqual({
      dylib: "/opt/simmic/libSimMicInjector.dylib",
      env: { SIMMIC_SHM_NAME: micShmNameForUdid(udid) },
    });

    await capability.setEnabled({
      udid,
      bundleId: null,
      options: { kind: "file", arg: "/tmp/sample.wav", loop: "1" },
      enabled: true,
    });
    await capability.setEnabled({
      udid,
      bundleId: null,
      options: { kind: "file", arg: "/tmp/sample.wav", loop: "true" },
      enabled: true,
    });
    await capability.setEnabled({
      udid,
      bundleId: null,
      options: { kind: "file", arg: "/tmp/sample.wav", loop: "0" },
      enabled: true,
    });
    await capability.setEnabled({
      udid,
      bundleId: null,
      options: { kind: "stream" },
      enabled: true,
    });
    await capability.setEnabled({
      udid,
      bundleId: null,
      options: { kind: "silence" },
      enabled: true,
    });

    expect(seen).toEqual([
      { udid, source: null, forceBuild: false },
      { udid, source: { kind: "file", arg: "/tmp/sample.wav", loop: true }, forceBuild: false },
      { udid, source: { kind: "file", arg: "/tmp/sample.wav", loop: true }, forceBuild: false },
      { udid, source: { kind: "file", arg: "/tmp/sample.wav", loop: false }, forceBuild: false },
      { udid, source: { kind: "stream" }, forceBuild: false },
      { udid, source: { kind: "silence" }, forceBuild: false },
    ]);
  });

  // The stand-in is `sh` under the helper's name. The arguments after the script give it the
  // ring argument that identifies the device, as `ps` shows it for the real helper.
  test("setEnabled({ enabled: false }) stops the running helper of this device and returns null", async () => {
    const udid = randomUUID().toUpperCase();
    const state = useTempStateDir();
    const binDir = mkdtempSync(join(tmpdir(), "mic-runtime-helper-"));
    const helperBin = join(binDir, "serve-sim-mic-helper");
    symlinkSync("/bin/sh", helperBin);
    const script = "echo ready; while :; do sleep 0.1; done";
    const helper = spawn(
      helperBin,
      ["-c", script, "serve-sim-mic-helper", "--shm", micShmNameForUdid(udid)],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    // The same program with the ring of another device. A pid file that names it is stale.
    const other = spawn(
      helperBin,
      ["-c", script, "serve-sim-mic-helper", "--shm", micShmNameForUdid(randomUUID())],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    try {
      await Promise.all(
        [helper, other].map((child) => new Promise((done) => child.stdout!.once("data", done))),
      );
      mkdirSync(dirname(micHelperPidFile(udid)), { recursive: true });

      writeFileSync(micHelperPidFile(udid), String(other.pid));
      await micCapability.setEnabled({ udid, bundleId: null, options: {}, enabled: false });
      expect(hasProcessExited(other.pid!)).toBe(false);
      expect(existsSync(micHelperPidFile(udid))).toBe(false);

      writeFileSync(micHelperPidFile(udid), String(helper.pid));
      const result = await micCapability.setEnabled({
        udid,
        bundleId: null,
        options: {},
        enabled: false,
      });

      expect(result).toBeNull();
      expect(hasProcessExited(helper.pid!)).toBe(true);
      expect(existsSync(micHelperPidFile(udid))).toBe(false);
    } finally {
      helper.kill("SIGKILL");
      other.kill("SIGKILL");
      rmSync(binDir, { recursive: true, force: true });
      state.restore();
    }
  }, 10_000);

  test("returns rollback only when a new helper was spawned and checks PID before stopping", async () => {
    const udid = randomUUID().toUpperCase();
    const stopped: string[] = [];
    let currentPid: number | null = 4242;

    const spawnedCap = createMicCapability({
      locateDylib: () => "/opt/simmic/libSimMicInjector.dylib",
      locateHelper: () => "/opt/simmic/serve-sim-mic-helper",
      assertLoaderBuilt: () => {},
      ensureHelper: async () => ({ shmName: micShmNameForUdid(udid), spawnedPid: 4242 }),
      stopHelper: (id) => stopped.push(id),
      readHelperPid: () => currentPid,
    });

    const spawnedResult = await spawnedCap.setEnabled({
      udid,
      bundleId: null,
      options: { kind: "silence" },
      enabled: true,
    });
    expect(typeof spawnedResult?.rollback).toBe("function");

    // If another helper replaced it before rollback, rollback leaves the newer PID alone.
    currentPid = 9999;
    await spawnedResult!.rollback!(new Error("publication failed"));
    expect(stopped).toEqual([]);

    // If the spawned helper is still the active PID, rollback stops it.
    currentPid = 4242;
    await spawnedResult!.rollback!(new Error("publication failed"));
    expect(stopped).toEqual([udid]);

    // A reused helper whose selection did not change needs no rollback.
    const reusedCap = createMicCapability({
      locateDylib: () => "/opt/simmic/libSimMicInjector.dylib",
      locateHelper: () => "/opt/simmic/serve-sim-mic-helper",
      assertLoaderBuilt: () => {},
      ensureHelper: async () => ({ shmName: micShmNameForUdid(udid), spawnedPid: null }),
      stopHelper: (id) => stopped.push(id),
    });
    const reusedResult = await reusedCap.setEnabled({
      udid,
      bundleId: null,
      options: { kind: "silence" },
      enabled: true,
    });
    expect(reusedResult?.rollback).toBeUndefined();
  });

  test("ensureMicHelperWithSource keeps an owned source on default join and hot-swaps on explicit switch", async () => {
    const udid = randomUUID().toUpperCase();
    const state = useTempStateDir();
    const socketPath = micHelperSocketFile(udid);
    try {
      unlinkSync(socketPath);
    } catch {}

    let statusReply: Record<string, unknown> = {
      ok: true,
      protocol: MIC_HELPER_PROTOCOL,
      helperRevision: MIC_HELPER_REVISION,
      source: "file",
      arg: "/tmp/keep.wav",
    };
    const received: Record<string, unknown>[] = [];
    const server = createNetServer((socket) => {
      let buf = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        buf += chunk;
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const cmd = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
        received.push(cmd);
        if (cmd.action === "status") {
          socket.end(JSON.stringify(statusReply) + "\n");
        } else if (cmd.action === "switch" && cmd.arg === "/tmp/missing.wav") {
          socket.end(JSON.stringify({ ok: false, error: "audio file not found" }) + "\n");
        } else {
          socket.end(JSON.stringify({ ok: true, source: cmd.source }) + "\n");
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
    const dummy = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
    mkdirSync(dirname(micHelperPidFile(udid)), { recursive: true });
    writeFileSync(micHelperPidFile(udid), String(dummy.pid));

    try {
      // Session default arming (source: null) queries status and keeps a file feed that has an owner.
      expect(
        await ensureMicHelperWithSource(
          { udid, source: null, forceBuild: false },
          { isFeedOwned: () => true },
        ),
      ).toEqual({
        shmName: micShmNameForUdid(udid),
        spawnedPid: null,
      });
      expect(received).toEqual([{ action: "status" }]);

      // This state directory has no `mic` record, so the same feed has no owner: a session that
      // was killed left it. Default arming resets it.
      await ensureMicHelperWithSource({ udid, source: null, forceBuild: false });
      expect(received.slice(1)).toEqual([
        { action: "status" },
        { action: "switch", source: "silence" },
      ]);

      // When status omits source, default arming falls back to silence.
      statusReply = {
        ok: true,
        protocol: MIC_HELPER_PROTOCOL,
        helperRevision: MIC_HELPER_REVISION,
      };
      await ensureMicHelperWithSource(
        { udid, source: null, forceBuild: false },
        { isFeedOwned: () => true },
      );
      expect(received.slice(3)).toEqual([
        { action: "status" },
        { action: "switch", source: "silence" },
      ]);

      // Explicit switch checks status then sends switch command with arg and loop.
      await ensureMicHelperWithSource({
        udid,
        source: { kind: "file", arg: "/tmp/clip.wav", loop: true },
        forceBuild: false,
      });
      expect(received.slice(5)).toEqual([
        { action: "status" },
        {
          action: "switch",
          source: "file",
          arg: "/tmp/clip.wav",
          loop: true,
        },
      ]);

      // Rejected switch throws helper error message.
      await expect(
        ensureMicHelperWithSource({
          udid,
          source: { kind: "file", arg: "/tmp/missing.wav" },
          forceBuild: false,
        }),
      ).rejects.toThrow("audio file not found");
    } finally {
      dummy.kill("SIGKILL");
      await new Promise<void>((resolve) => server.close(() => resolve()));
      try {
        unlinkSync(socketPath);
      } catch {}
      state.restore();
    }
  });
});

interface FakeHelper {
  pid: number;
  instance: string;
  selections: number;
  feed: ResolvedMicSource;
  /** The whole status reply of a helper from an earlier release. */
  status?: MicHelperReply;
  initialError?: string;
}

type SwitchCommand = { action: "switch"; source: string; arg?: string; loop?: boolean };

/**
 * What a request gets in place of a reply:
 * - `exits`: the helper is gone, and nothing serves the socket.
 * - `exits-and-closes`: the helper took the request, and exited before it sent a reply.
 * - `closes`: the helper closed the connection with no reply, and lives.
 * - `exits-shutting-down`: the helper began to stop, refused the request with
 *   "helper is shutting down", and then exited.
 */
type NoReply = "exits" | "exits-and-closes" | "closes" | "exits-shutting-down";

/** The error of sendMicHelperCommand for a connection that closed before a reply. */
const closedConnection = () =>
  Object.assign(new Error("socket closed"), { code: "ERR_MIC_HELPER_CLOSED" });

/**
 * One device's helper state, as serve-sim sees it: the helper that answers on the control socket
 * (`serving`) and the PID in this state directory's pid file (`pidFile`). A helper of another
 * serve-sim is `serving` with no pid file here.
 */
function fakeMicHost(
  init: {
    running?: {
      pid: number;
      feed?: ResolvedMicSource;
      status?: MicHelperReply;
      /** False for a helper that another serve-sim started. */
      recorded?: boolean;
      /** The pid file names a live process and nothing answers on the socket. */
      socketDown?: boolean;
      statusError?: Error;
    };
    feedOwned?: boolean;
    loader?: boolean;
    refusedStatusReads?: number;
    refusedCode?: string;
    rejectSwitch?: (command: SwitchCommand) => string | undefined;
    omitToken?: boolean;
    /** The first source of a new helper fails, and the helper sends silence. */
    initialError?: string;
    /** A new helper exits with this status and never opens its socket. */
    earlyExit?: number | null;
    /** A new helper keeps running and never opens its socket. */
    neverServes?: boolean;
    shutdown?: "accept" | "refuse" | "ignore" | "replaced";
    /**
     * What the live owner does at the first `status` request after a new helper exited with
     * status 3: it is gone before it replies, it replies and then exits, or it replies and the
     * helper of a third serve-sim takes its place.
     */
    ownerAtFirstRead?: "gone" | "exits-after-reply" | "replaced-after-reply";
    /** Decides, for each request to the helper `pid` that serves the socket, if it gets no reply. */
    noReply?: (request: { action: string }, pid: number) => NoReply | undefined;
    /** Helpers of other serve-sim processes. Each takes the ring when `noReply` ends the one before. */
    nextOwners?: number[];
  } = {},
) {
  let nextPid = 5000;
  let refused = init.refusedStatusReads ?? 0;
  let ownerAtFirstRead = init.ownerAtFirstRead;
  const nextOwners = [...(init.nextOwners ?? [])];
  const exited = new Set<number>();
  const newHelper = (pid: number, feed: ResolvedMicSource): FakeHelper => ({
    pid,
    instance: pid.toString(16).padStart(16, "0"),
    selections: feed.kind === "stream" ? 1 : 0,
    feed,
  });
  const host = {
    serving: null as FakeHelper | null,
    pidFile: null as number | null,
  };
  if (init.running) {
    if (!init.running.socketDown) {
      host.serving = {
        ...newHelper(init.running.pid, init.running.feed ?? { kind: "silence" }),
        status: init.running.status,
      };
    }
    if (init.running.recorded !== false) host.pidFile = init.running.pid;
  }
  const calls = {
    spawned: [] as {
      pid: number;
      helperBin: string;
      source: string;
      arg?: string;
      loop?: boolean;
    }[],
    /** The pid file's PID at each stop through the pid file. */
    stopped: [] as (number | null)[],
    /** Helpers stopped through their own handle. */
    killed: [] as number[],
    detached: [] as number[],
    recorded: [] as number[],
    builds: 0,
    commands: [] as object[],
  };
  const socketDown = (code: string) =>
    Object.assign(
      new Error(code === "ENOENT" ? "mic helper socket not found" : `connect ${code}`),
      { code },
    );
  const statusOf = (helper: FakeHelper): MicHelperReply =>
    helper.status
      ? { ...helper.status }
      : {
          ok: true,
          protocol: MIC_HELPER_PROTOCOL,
          helperRevision: MIC_HELPER_REVISION,
          pid: helper.pid,
          helperInstance: helper.instance,
          source: helper.feed.kind,
          ...(helper.feed.arg !== undefined ? { arg: helper.feed.arg } : {}),
          ...(helper.feed.loop !== undefined ? { loop: helper.feed.loop } : {}),
          ...(helper.feed.kind === "stream"
            ? { streamSelection: `${helper.instance}-${helper.selections}` }
            : {}),
          ...(helper.initialError ? { initialError: helper.initialError } : {}),
        };
  const deps: MicRuntimeDeps = {
    locateDylib: () => "/stub/libSimMicInjector.dylib",
    buildDylib: () => "/stub/libSimMicInjector.dylib",
    locateHelper: () => "/stub/serve-sim-mic-helper",
    buildHelper: () => {
      calls.builds++;
      return "/rebuilt/serve-sim-mic-helper";
    },
    assertLoaderBuilt: () => {
      if (init.loader === false) throw new Error("Capability loader not built");
    },
    isAlive: () =>
      host.pidFile !== null &&
      (host.serving?.pid === host.pidFile ||
        (init.running?.socketDown === true && host.pidFile === init.running.pid)),
    readHelperPid: () => host.pidFile,
    recordHelperPid: (_udid, pid) => {
      calls.recorded.push(pid);
      host.pidFile = pid;
    },
    isFeedOwned: () => init.feedOwned ?? false,
    hasExited: (pid) => exited.has(pid),
    sendCommand: async (_udid, command) => {
      calls.commands.push(command);
      const request = command as { action: string };
      if (request.action === "status") {
        if (calls.spawned.length === 0 && init.running?.statusError) throw init.running.statusError;
        if (calls.spawned.length > 0 && refused > 0) {
          refused--;
          throw socketDown(init.refusedCode ?? "ECONNREFUSED");
        }
      }
      let serving = host.serving;
      const noReply = serving ? init.noReply?.(request, serving.pid) : undefined;
      if (serving && noReply) {
        if (noReply !== "closes") {
          exited.add(serving.pid);
          const next = nextOwners.shift();
          host.serving = next === undefined ? null : newHelper(next, { kind: "silence" });
        }
        if (noReply === "exits-shutting-down") {
          return {
            ok: false,
            pid: serving.pid,
            error: "helper is shutting down",
          } as MicHelperReply;
        }
        throw noReply === "exits" ? socketDown("ENOENT") : closedConnection();
      }
      if (serving && ownerAtFirstRead && request.action === "status" && calls.spawned.length > 0) {
        const reply = statusOf(serving);
        exited.add(serving.pid);
        host.serving =
          ownerAtFirstRead === "replaced-after-reply"
            ? newHelper(serving.pid + 1, { kind: "silence" })
            : null;
        const gone = ownerAtFirstRead === "gone";
        ownerAtFirstRead = undefined;
        if (!gone) return reply;
        serving = null;
      }
      if (!serving) throw socketDown("ENOENT");
      if (request.action === "status") return statusOf(serving);
      if (request.action === "switch") {
        const next = command as SwitchCommand;
        const rejection = init.rejectSwitch?.(next);
        if (rejection) return { ok: false, error: rejection };
        serving.feed = {
          kind: next.source as ResolvedMicSource["kind"],
          ...(next.arg !== undefined ? { arg: next.arg } : {}),
          ...(next.loop !== undefined ? { loop: next.loop } : {}),
        };
        if (next.source === "stream") serving.selections++;
        return {
          ok: true,
          source: next.source,
          pid: serving.pid,
          helperInstance: serving.instance,
          ...(next.source === "stream" && !init.omitToken
            ? { streamSelection: `${serving.instance}-${serving.selections}` }
            : {}),
        };
      }
      if (request.action === "shutdown") {
        const mode = init.shutdown ?? "accept";
        if (mode === "refuse") return { ok: false, error: "unknown action" };
        if (mode !== "ignore") {
          exited.add(serving.pid);
          host.serving =
            mode === "replaced" ? newHelper(serving.pid + 1, { kind: "silence" }) : null;
        }
        return { ok: true, shutdown: true };
      }
      return { ok: false, error: "unknown action" };
    },
    spawnHelper: (args): StartedMicHelper => {
      const pid = nextPid++;
      calls.spawned.push({
        pid,
        helperBin: args.helperBin,
        source: args.source,
        arg: args.arg,
        loop: args.loop,
      });
      let exit: number | null | undefined;
      if (init.earlyExit !== undefined) exit = init.earlyExit;
      else if (init.neverServes) exit = undefined;
      // The real helper exits with status 3 when a live helper has the device's ring.
      else if (host.serving) exit = 3;
      else {
        host.serving = init.initialError
          ? { ...newHelper(pid, { kind: "silence" }), initialError: init.initialError }
          : newHelper(pid, {
              kind: args.source,
              ...(args.arg !== undefined ? { arg: args.arg } : {}),
              ...(args.loop !== undefined ? { loop: args.loop } : {}),
            });
      }
      return {
        pid,
        logPath: "/stub/mic.log",
        exitStatus: () => exit,
        detach: () => void calls.detached.push(pid),
        stop: async () => {
          calls.killed.push(pid);
          if (host.serving?.pid === pid) host.serving = null;
          exit = null;
        },
      };
    },
    stopHelper: () => {
      calls.stopped.push(host.pidFile);
      if (host.pidFile !== null && host.serving?.pid === host.pidFile) {
        exited.add(host.pidFile);
        host.serving = null;
      }
      host.pidFile = null;
    },
    helperStartTimeoutMs: 250,
    ownerReplyTimeoutMs: 150,
    ownerExitTimeoutMs: 150,
    closedHelperExitTimeoutMs: 100,
  };
  return { capability: createMicCapability(deps), deps, host, calls };
}

const actionsOf = (commands: object[]) => commands.map((c) => (c as { action: string }).action);
const switchesOf = (commands: object[]) =>
  commands.filter((c) => (c as { action: string }).action === "switch");

describe("mic helper lifecycle, protocol replacement, and startup probing", () => {
  const udid = randomUUID().toUpperCase();
  const shmName = micShmNameForUdid(udid);

  const enableFile = {
    udid,
    bundleId: null,
    enabled: true,
    options: { kind: "file", arg: "/stub/tone.wav", loop: "1" },
  };
  const tone: ResolvedMicSource = { kind: "file", arg: "/stub/tone.wav", loop: true };

  test("a missing capability loader fails enable before a helper starts", async () => {
    const { capability, calls } = fakeMicHost({ loader: false });
    await expect(capability.setEnabled(enableFile)).rejects.toThrow("Capability loader not built");
    expect(calls.spawned).toEqual([]);
  });

  test("a running helper without the current protocol or helperRevision is replaced with its owned feed", async () => {
    for (const staleStatus of [
      { ok: true, source: "file", arg: "/stub/old.wav", loop: true },
      {
        ok: true,
        protocol: 1,
        helperRevision: 1,
        source: "file",
        arg: "/stub/old.wav",
        loop: true,
      },
      { ok: true, protocol: MIC_HELPER_PROTOCOL, source: "file", arg: "/stub/old.wav", loop: true },
      {
        ok: true,
        protocol: MIC_HELPER_PROTOCOL,
        helperRevision: MIC_HELPER_REVISION - 1,
        source: "file",
        arg: "/stub/old.wav",
        loop: true,
      },
    ] satisfies MicHelperReply[]) {
      const { capability, calls, host } = fakeMicHost({
        running: { pid: 4000, status: staleStatus },
        feedOwned: true,
      });
      const prepared = await capability.setEnabled({ ...enableFile, options: {} });
      expect(calls.stopped).toEqual([4000]);
      expect(calls.spawned).toEqual([
        {
          pid: 5000,
          helperBin: "/stub/serve-sim-mic-helper",
          source: "file",
          arg: "/stub/old.wav",
          loop: true,
        },
      ]);
      expect(switchesOf(calls.commands)).toEqual([]);
      expect(host.pidFile).toBe(5000);
      expect(calls.detached).toEqual([5000]);
      calls.stopped.length = 0;
      await prepared!.rollback!(new Error("publication failed"));
      expect(calls.stopped).toEqual([5000]);
    }
  });

  test("a replaced helper does not carry a feed that no session and no standalone enable owns", async () => {
    const { capability, calls } = fakeMicHost({
      running: {
        pid: 4000,
        status: { ok: true, protocol: 1, source: "file", arg: "/stub/abandoned.wav", loop: true },
      },
      feedOwned: false,
    });
    await capability.setEnabled({ ...enableFile, options: {} });
    expect(calls.stopped).toEqual([4000]);
    expect(calls.spawned.map(({ source, arg }) => ({ source, arg }))).toEqual([
      { source: "silence", arg: undefined },
    ]);
  });

  test("a replaced helper starts with the old feed, then switches, and keeps the old feed on failed switch", async () => {
    const { capability, calls, host } = fakeMicHost({
      running: {
        pid: 4000,
        status: {
          ok: true,
          protocol: MIC_HELPER_PROTOCOL,
          source: "file",
          arg: "/stub/old.wav",
          loop: false,
        },
      },
      rejectSwitch: () => "could not decode audio file",
    });
    await expect(capability.setEnabled(enableFile)).rejects.toThrow("could not decode audio file");
    expect(calls.stopped).toEqual([4000]);
    expect(calls.spawned.map(({ pid, source, arg, loop }) => ({ pid, source, arg, loop }))).toEqual(
      [{ pid: 5000, source: "file", arg: "/stub/old.wav", loop: false }],
    );
    expect(calls.commands).toContainEqual({
      action: "switch",
      source: "file",
      arg: "/stub/tone.wav",
      loop: true,
    });
    // The replacement stays, with the old feed.
    expect(host.serving).toMatchObject({
      pid: 5000,
      feed: { kind: "file", arg: "/stub/old.wav", loop: false },
    });
    expect(host.pidFile).toBe(5000);
  });

  // Bun reports ENOENT for every failed connect to a unix socket. Node gives the three codes.
  test.each(["ECONNREFUSED", "ENOENT", "ENOTSOCK"])(
    "enable waits for a new helper whose socket gives %s at first",
    async (code) => {
      const { capability, calls, host } = fakeMicHost({ refusedStatusReads: 2, refusedCode: code });
      const prepared = await capability.setEnabled(enableFile);
      expect(prepared).not.toBeNull();
      expect(calls.stopped).toEqual([null]);
      expect(actionsOf(calls.commands)).toEqual(["status", "status", "status"]);
      expect(host.pidFile).toBe(5000);
    },
  );

  // A live owner that exits closes the connection of a request that it has not answered. The new
  // helper then gets the socket, so the closed connection must not end the wait.
  test("enable waits for a new helper when a connection closes with no reply at first", async () => {
    let closed = 0;
    const { capability, calls, host } = fakeMicHost({
      noReply: () => (closed++ < 2 ? "closes" : undefined),
    });
    const prepared = await capability.setEnabled(enableFile);
    expect(prepared).not.toBeNull();
    expect(actionsOf(calls.commands)).toEqual(["status", "status", "status"]);
    expect(calls.spawned).toHaveLength(1);
    expect(host.pidFile).toBe(5000);
  });

  test("enable fails and stops a new helper that closes every connection with no reply", async () => {
    const { capability, calls, host } = fakeMicHost({ noReply: () => "closes" });
    await expect(capability.setEnabled(enableFile)).rejects.toThrow(
      "mic helper did not report its source: socket closed — see log at /stub/mic.log",
    );
    expect(calls.spawned).toHaveLength(1);
    expect(calls.killed).toEqual([5000]);
    expect(host.pidFile).toBeNull();
  });

  test("enable fails and stops a new helper that never opens its socket, and records no PID", async () => {
    const { capability, calls, host } = fakeMicHost({ neverServes: true });
    await expect(capability.setEnabled(enableFile)).rejects.toThrow(
      "mic helper did not report its source: mic helper socket not found — see log at /stub/mic.log",
    );
    expect(calls.killed).toEqual([5000]);
    expect(calls.recorded).toEqual([]);
    expect(host.pidFile).toBeNull();
  });

  // The control socket path is the same for every serve-sim on the Mac. A live helper that
  // another serve-sim started answers there while the new helper has not yet exited.
  test("a status reply from another helper does not make a new helper ready", async () => {
    const { deps, calls, host } = fakeMicHost({
      running: { pid: 7000, recorded: false },
      neverServes: true,
    });
    await expect(
      ensureMicHelperWithSource({ udid, source: tone, forceBuild: false }, deps),
    ).rejects.toThrow(
      "mic helper did not report its source: another mic helper (pid 7000) answered on the control socket",
    );
    expect(calls.killed).toEqual([5000]);
    expect(calls.recorded).toEqual([]);
    expect(host.pidFile).toBeNull();
    // The other helper keeps its feed.
    expect(switchesOf(calls.commands)).toEqual([]);
    expect(host.serving?.pid).toBe(7000);
  });

  test("a reply without a pid does not make a new helper ready", async () => {
    const { deps, calls } = fakeMicHost({
      running: {
        pid: 7000,
        recorded: false,
        status: { ok: true, protocol: MIC_HELPER_PROTOCOL, helperRevision: 1, source: "silence" },
      },
      neverServes: true,
    });
    await expect(
      ensureMicHelperWithSource({ udid, source: tone, forceBuild: false }, deps),
    ).rejects.toThrow("the reply on the control socket has no helper pid");
    expect(calls.killed).toEqual([5000]);
    expect(calls.recorded).toEqual([]);
  });

  test("enable fails and stops the new helper when the requested source reports initialError", async () => {
    const { capability, calls, host } = fakeMicHost({
      initialError: "could not decode audio file",
    });
    await expect(capability.setEnabled(enableFile)).rejects.toThrow(
      "mic source file failed: could not decode audio file",
    );
    expect(calls.spawned.map((s) => s.pid)).toEqual([5000]);
    expect(calls.stopped).toEqual([null, 5000]);
    expect(host.pidFile).toBeNull();
  });

  test("a carried-over feed that reports initialError on replacement keeps silence instead of failing", async () => {
    const { capability, calls } = fakeMicHost({
      running: {
        pid: 4000,
        status: { ok: true, source: "file", arg: "/stub/gone.wav", loop: false },
      },
      feedOwned: true,
      initialError: "audio file not found",
    });
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      const prepared = await capability.setEnabled({ ...enableFile, options: {} });
      expect(prepared).not.toBeNull();
      expect(logged.mock.calls.flat().join("\n")).toContain(
        "mic source file failed: audio file not found; the microphone sends silence",
      );
    } finally {
      logged.mockRestore();
    }
    expect(calls.stopped).toEqual([4000]);
    expect(calls.spawned.map(({ pid, source, arg, loop }) => ({ pid, source, arg, loop }))).toEqual(
      [{ pid: 5000, source: "file", arg: "/stub/gone.wav", loop: false }],
    );
  });

  test("a dead or stale socket during status probe falls through to helper replacement", async () => {
    const { capability, calls, host } = fakeMicHost({ running: { pid: 4000, socketDown: true } });
    const prepared = await capability.setEnabled(enableFile);
    expect(prepared).not.toBeNull();
    expect(calls.stopped).toEqual([4000]);
    expect(calls.spawned).toHaveLength(1);
    expect(host.pidFile).toBe(5000);
  });

  test("a live helper that does not answer in time is not replaced", async () => {
    const { capability, calls, host } = fakeMicHost({
      running: { pid: 4000, statusError: new Error("helper timeout") },
    });
    await expect(capability.setEnabled(enableFile)).rejects.toThrow("helper timeout");
    expect(calls.stopped).toEqual([]);
    expect(calls.spawned).toEqual([]);
    expect(host.pidFile).toBe(4000);
  });

  test("a failed rebuild leaves the running helper, and a forced build replaces it with its owned feed", async () => {
    const failing = fakeMicHost({ running: { pid: 4000 } });
    await expect(
      ensureMicHelperWithSource(
        { udid, source: { kind: "silence" }, forceBuild: true },
        {
          ...failing.deps,
          buildHelper: () => {
            throw new Error("clang failed");
          },
        },
      ),
    ).rejects.toThrow("clang failed");
    expect(failing.calls.commands).toEqual([]);
    expect(failing.calls.stopped).toEqual([]);
    expect(failing.calls.spawned).toEqual([]);

    const { deps, calls } = fakeMicHost({
      running: { pid: 4000, feed: { kind: "file", arg: "/tmp/active.wav", loop: true } },
      feedOwned: true,
    });
    expect(await ensureMicHelperWithSource({ udid, source: null, forceBuild: true }, deps)).toEqual(
      { shmName, spawnedPid: 5000 },
    );
    expect(calls.builds).toBe(1);
    expect(actionsOf(calls.commands)).toEqual(["status", "status"]);
    expect(calls.stopped).toEqual([4000]);
    expect(calls.spawned).toEqual([
      {
        pid: 5000,
        helperBin: "/rebuilt/serve-sim-mic-helper",
        source: "file",
        arg: "/tmp/active.wav",
        loop: true,
      },
    ]);
  });
});

describe("a new mic helper that exits with status 3", () => {
  const udid = randomUUID().toUpperCase();
  const shmName = micShmNameForUdid(udid);
  const other: ResolvedMicSource = { kind: "file", arg: "/stub/other.wav", loop: true };

  test("serve-sim adopts a live helper of the current revision and records its PID", async () => {
    const { deps, calls, host } = fakeMicHost({
      running: { pid: 7000, recorded: false, feed: other },
    });
    const result = await ensureMicHelperWithSource(
      { udid, source: { kind: "stream" }, forceBuild: false },
      deps,
    );
    expect(result).toEqual({
      shmName,
      spawnedPid: null,
      streamSelection: `${host.serving!.instance}-1`,
      previousFeed: other,
    });
    expect(calls.spawned).toHaveLength(1);
    // The last `status` confirms that the owner still answers, before its PID is recorded.
    expect(actionsOf(calls.commands)).toEqual(["status", "switch", "status"]);
    expect(calls.recorded).toEqual([7000]);
    expect(host.pidFile).toBe(7000);
    expect(host.serving?.pid).toBe(7000);
    expect(calls.killed).toEqual([]);
  });

  test("default arming resets an adopted feed that has no owner, and keeps one that has", async () => {
    const abandoned = fakeMicHost({ running: { pid: 7000, recorded: false, feed: other } });
    expect(
      await ensureMicHelperWithSource({ udid, source: null, forceBuild: false }, abandoned.deps),
    ).toEqual({ shmName, spawnedPid: null });
    expect(switchesOf(abandoned.calls.commands)).toEqual([{ action: "switch", source: "silence" }]);
    expect(abandoned.host.serving?.feed).toEqual({ kind: "silence" });

    const owned = fakeMicHost({
      running: { pid: 7000, recorded: false, feed: other },
      feedOwned: true,
    });
    await ensureMicHelperWithSource({ udid, source: null, forceBuild: false }, owned.deps);
    expect(switchesOf(owned.calls.commands)).toEqual([]);
    expect(owned.host.serving?.feed).toEqual(other);
    expect(owned.host.pidFile).toBe(7000);
  });

  test("serve-sim shuts down a live helper of another revision and starts its own", async () => {
    const { deps, calls, host } = fakeMicHost({
      running: {
        pid: 7000,
        recorded: false,
        status: { ok: true, protocol: MIC_HELPER_PROTOCOL, helperRevision: 1, source: "silence" },
      },
    });
    const result = await ensureMicHelperWithSource(
      { udid, source: { kind: "silence" }, forceBuild: false },
      deps,
    );
    expect(result).toEqual({ shmName, spawnedPid: 5001 });
    expect(calls.spawned.map((s) => s.pid)).toEqual([5000, 5001]);
    expect(actionsOf(calls.commands)).toContain("shutdown");
    expect(calls.recorded).toEqual([5001]);
    expect(host.serving?.pid).toBe(5001);
  });

  test("a forced build shuts down a live helper of the current revision and starts the new binary", async () => {
    const { deps, calls, host } = fakeMicHost({ running: { pid: 7000, recorded: false } });
    const result = await ensureMicHelperWithSource(
      { udid, source: { kind: "silence" }, forceBuild: true },
      deps,
    );
    expect(result).toEqual({ shmName, spawnedPid: 5001 });
    expect(calls.builds).toBe(1);
    expect(calls.spawned.map((s) => s.helperBin)).toEqual([
      "/rebuilt/serve-sim-mic-helper",
      "/rebuilt/serve-sim-mic-helper",
    ]);
    expect(actionsOf(calls.commands)).toEqual(["status", "shutdown", "status"]);
    expect(host.pidFile).toBe(5001);
  });

  test.each([
    ["refuse", "unknown action"],
    ["ignore", "it did not exit after the shutdown request"],
  ] as const)(
    "an owner that cannot be replaced (%s) fails the enable and names its PID",
    async (shutdown, reason) => {
      const { deps, calls, host } = fakeMicHost({
        running: {
          pid: 7000,
          recorded: false,
          status: {
            ok: true,
            protocol: MIC_HELPER_PROTOCOL,
            helperRevision: MIC_HELPER_REVISION + 1,
            pid: 7000,
            source: "silence",
          },
        },
        shutdown,
      });
      const error = await ensureMicHelperWithSource(
        { udid, source: { kind: "silence" }, forceBuild: false },
        deps,
      ).catch((caught: unknown) => caught as Error);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(
        `Another mic helper (pid 7000) owns the microphone of ${udid} and could not be ` +
          `replaced: ${reason}. Stop it with \`kill 7000\`, then retry.`,
      );
      // The pid file never names a helper that this call did not make ready or adopt.
      expect(calls.recorded).toEqual([]);
      expect(host.pidFile).toBeNull();
      expect(calls.killed).toEqual([]);
    },
  );

  // Another serve-sim replaced the owner at the same time: its new helper has the ring.
  test("a helper that took the ring after the shutdown is adopted, and named when a forced build cannot use it", async () => {
    const earlier: MicHelperReply = {
      ok: true,
      protocol: MIC_HELPER_PROTOCOL,
      helperRevision: MIC_HELPER_REVISION + 1,
      pid: 7000,
      source: "silence",
    };
    const adopting = fakeMicHost({
      running: { pid: 7000, recorded: false, status: earlier },
      shutdown: "replaced",
    });
    expect(
      await ensureMicHelperWithSource(
        { udid, source: { kind: "silence" }, forceBuild: false },
        adopting.deps,
      ),
    ).toEqual({ shmName, spawnedPid: null });
    expect(adopting.calls.spawned).toHaveLength(2);
    expect(adopting.calls.recorded).toEqual([7001]);
    expect(adopting.host.serving?.pid).toBe(7001);
    expect(actionsOf(adopting.calls.commands).filter((a) => a === "shutdown")).toHaveLength(1);

    const forced = fakeMicHost({ running: { pid: 7000, recorded: false }, shutdown: "replaced" });
    await expect(
      ensureMicHelperWithSource(
        { udid, source: { kind: "silence" }, forceBuild: true },
        forced.deps,
      ),
    ).rejects.toThrow(
      `Another mic helper (pid 7001) owns the microphone of ${udid} and could not be ` +
        "replaced: it took the ring after the earlier owner shut down. Stop it with " +
        "`kill 7001`, then retry.",
    );
    // The second owner gets no `shutdown`: two serve-sim processes must not replace each other.
    expect(actionsOf(forced.calls.commands).filter((a) => a === "shutdown")).toHaveLength(1);
    expect(forced.calls.recorded).toEqual([]);
    expect(forced.host.pidFile).toBeNull();
    expect(forced.host.serving?.pid).toBe(7001);
  });

  test("an owner that exited before it was asked is not an owner: serve-sim starts once more", async () => {
    const { deps, calls, host } = fakeMicHost({
      running: { pid: 7000, recorded: false },
      ownerAtFirstRead: "gone",
    });
    expect(
      await ensureMicHelperWithSource(
        { udid, source: { kind: "silence" }, forceBuild: false },
        deps,
      ),
    ).toEqual({ shmName, spawnedPid: 5001 });
    expect(calls.spawned.map((s) => s.pid)).toEqual([5000, 5001]);
    expect(calls.recorded).toEqual([5001]);
    expect(host.serving?.pid).toBe(5001);
  });

  // The owner takes the `status` request and exits before it sends a reply. The next request
  // finds its socket down, so the owner is gone and not only silent.
  test("an owner that closes the connection and exits before its reply is not an owner: serve-sim starts once more", async () => {
    let asked = 0;
    const { deps, calls, host } = fakeMicHost({
      running: { pid: 7000, recorded: false },
      noReply: (_request, pid) => (pid === 7000 && asked++ === 0 ? "exits-and-closes" : undefined),
    });
    expect(
      await ensureMicHelperWithSource(
        { udid, source: { kind: "silence" }, forceBuild: false },
        deps,
      ),
    ).toEqual({ shmName, spawnedPid: 5001 });
    expect(calls.spawned.map((s) => s.pid)).toEqual([5000, 5001]);
    expect(calls.recorded).toEqual([5001]);
    expect(host.serving?.pid).toBe(5001);
  });

  // The request after the owner's first reply: the second `status` of default arming, or the
  // `switch` of an explicit source. The owner exits while it has that request.
  test.each([
    ["default arming", null, { shmName, spawnedPid: 5001 }],
    [
      "an explicit source",
      { kind: "stream" } as ResolvedMicSource,
      { shmName, spawnedPid: 5001, streamSelection: `${(5001).toString(16).padStart(16, "0")}-2` },
    ],
  ])(
    "an owner that exits during a request closes the connection: it is not adopted, and a new helper starts (%s)",
    async (_name, source, expected) => {
      let asked = 0;
      const { deps, calls, host } = fakeMicHost({
        running: { pid: 7000, recorded: false },
        noReply: (_request, pid) =>
          pid === 7000 && asked++ === 1 ? "exits-and-closes" : undefined,
      });
      expect(await ensureMicHelperWithSource({ udid, source, forceBuild: false }, deps)).toEqual(
        expected,
      );
      expect(actionsOf(calls.commands).slice(0, 2)).toEqual([
        "status",
        source ? "switch" : "status",
      ]);
      expect(calls.spawned.map((s) => s.pid)).toEqual([5000, 5001]);
      expect(calls.recorded).toEqual([5001]);
      expect(host.pidFile).toBe(5001);
      expect(host.serving?.pid).toBe(5001);
    },
  );

  // A live helper also closes a connection with no reply, for example when it has too many
  // clients. It keeps the ring, so serve-sim must not start a helper in its place.
  test("an owner that closes the connection and lives is not replaced, and its PID is not recorded", async () => {
    let asked = 0;
    const { deps, calls, host } = fakeMicHost({
      running: { pid: 7000, recorded: false },
      noReply: () => (asked++ === 1 ? "closes" : undefined),
    });
    await expect(
      ensureMicHelperWithSource({ udid, source: { kind: "stream" }, forceBuild: false }, deps),
    ).rejects.toThrow("socket closed");
    expect(actionsOf(calls.commands)).toEqual(["status", "switch"]);
    // Only the helper that exited with status 3.
    expect(calls.spawned.map((s) => s.pid)).toEqual([5000]);
    expect(calls.recorded).toEqual([]);
    expect(host.pidFile).toBeNull();
    expect(host.serving?.pid).toBe(7000);
  });

  test("an owner that closes every connection and lives fails the enable, and no second helper starts", async () => {
    const { deps, calls, host } = fakeMicHost({
      running: { pid: 7000, recorded: false },
      noReply: () => "closes",
    });
    await expect(
      ensureMicHelperWithSource({ udid, source: { kind: "silence" }, forceBuild: false }, deps),
    ).rejects.toThrow(
      `Another mic helper owns the microphone of ${udid} and could not be replaced: ` +
        "it does not answer (socket closed).",
    );
    expect(calls.spawned.map((s) => s.pid)).toEqual([5000]);
    expect(calls.recorded).toEqual([]);
    expect(host.serving?.pid).toBe(7000);
  });

  // Each owner answers the first `status` and exits before the second one.
  test("a second owner that also exits while serve-sim adopts it fails the enable", async () => {
    const asked = new Map<number, number>();
    const { deps, calls, host } = fakeMicHost({
      running: { pid: 7000, recorded: false },
      nextOwners: [7001],
      noReply: (_request, pid) => {
        asked.set(pid, (asked.get(pid) ?? 0) + 1);
        return asked.get(pid) === 2 ? "exits" : undefined;
      },
    });
    await expect(
      ensureMicHelperWithSource({ udid, source: null, forceBuild: false }, deps),
    ).rejects.toThrow(
      `The mic helper (pid 7001) of ${udid} exited while serve-sim adopted it. Retry.`,
    );
    // One start for each owner, and no third one.
    expect(calls.spawned.map((s) => s.pid)).toEqual([5000, 5001]);
    expect(actionsOf(calls.commands)).toEqual(["status", "status", "status", "status"]);
    expect(calls.recorded).toEqual([]);
    expect(host.pidFile).toBeNull();
    expect(calls.killed).toEqual([]);
  });

  // The owner can exit by itself between its `status` reply and the `shutdown` request.
  test.each([
    ["its socket is down", "exits"],
    ["it closes the connection with no reply", "exits-and-closes"],
    ["it refuses the request because it is already stopping", "exits-shutting-down"],
  ] as const)(
    "an owner that is gone at the shutdown request counts as stopped (%s)",
    async (_name, noReply) => {
      const { deps, calls, host } = fakeMicHost({
        running: { pid: 7000, recorded: false },
        noReply: (request) => (request.action === "shutdown" ? noReply : undefined),
      });
      expect(
        await ensureMicHelperWithSource(
          { udid, source: { kind: "silence" }, forceBuild: true },
          deps,
        ),
      ).toEqual({ shmName, spawnedPid: 5001 });
      expect(actionsOf(calls.commands)).toEqual(["status", "shutdown", "status"]);
      expect(calls.spawned.map((s) => s.pid)).toEqual([5000, 5001]);
      expect(calls.recorded).toEqual([5001]);
      expect(host.serving?.pid).toBe(5001);
    },
  );

  test("an owner that closes the connection of the shutdown request and lives fails the enable", async () => {
    const { deps, calls, host } = fakeMicHost({
      running: { pid: 7000, recorded: false },
      noReply: (request) => (request.action === "shutdown" ? "closes" : undefined),
    });
    await expect(
      ensureMicHelperWithSource({ udid, source: { kind: "silence" }, forceBuild: true }, deps),
    ).rejects.toThrow(
      `Another mic helper (pid 7000) owns the microphone of ${udid} and could not be ` +
        "replaced: shutdown failed (socket closed). Stop it with `kill 7000`, then retry.",
    );
    expect(calls.spawned.map((s) => s.pid)).toEqual([5000]);
    expect(calls.recorded).toEqual([]);
    expect(host.serving?.pid).toBe(7000);
  });

  test.each([
    ["default arming", null, { shmName, spawnedPid: 5001 }],
    [
      "an explicit source",
      { kind: "stream" } as ResolvedMicSource,
      { shmName, spawnedPid: 5001, streamSelection: `${(5001).toString(16).padStart(16, "0")}-2` },
    ],
  ])(
    "an owner that exits after its reply is not adopted, and its PID is not recorded (%s)",
    async (_name, source, expected) => {
      const { deps, calls, host } = fakeMicHost({
        running: { pid: 7000, recorded: false },
        ownerAtFirstRead: "exits-after-reply",
      });
      expect(await ensureMicHelperWithSource({ udid, source, forceBuild: false }, deps)).toEqual(
        expected,
      );
      expect(calls.spawned.map((s) => s.pid)).toEqual([5000, 5001]);
      expect(calls.recorded).toEqual([5001]);
      expect(host.pidFile).toBe(5001);
      expect(host.serving?.pid).toBe(5001);
    },
  );

  test("an owner that another helper replaced after its reply is not recorded; the new owner is adopted", async () => {
    const { deps, calls, host } = fakeMicHost({
      running: { pid: 7000, recorded: false },
      ownerAtFirstRead: "replaced-after-reply",
    });
    expect(
      await ensureMicHelperWithSource({ udid, source: null, forceBuild: false }, deps),
    ).toEqual({ shmName, spawnedPid: null });
    expect(calls.recorded).toEqual([7001]);
    expect(host.pidFile).toBe(7001);
  });

  test("a helper of this state directory that exits after its reply is replaced, with its owned feed", async () => {
    let exits = true;
    const { deps, calls, host } = fakeMicHost({
      running: { pid: 7000, feed: other },
      feedOwned: true,
      rejectSwitch: () => {
        if (!exits) return undefined;
        // The helper exits when the first switch arrives.
        exits = false;
        host.serving = null;
        throw Object.assign(new Error("mic helper socket not found"), { code: "ENOENT" });
      },
    });
    const result = await ensureMicHelperWithSource(
      { udid, source: { kind: "silence" }, forceBuild: false },
      deps,
    );
    expect(result).toEqual({ shmName, spawnedPid: 5000 });
    // The new helper starts with the feed that has an owner, and then gets the switch.
    expect(calls.spawned).toEqual([
      {
        pid: 5000,
        helperBin: "/stub/serve-sim-mic-helper",
        source: "file",
        arg: other.arg,
        loop: true,
      },
    ]);
    expect(calls.stopped).toEqual([7000]);
    expect(host.pidFile).toBe(5000);
    expect(host.serving?.feed).toEqual({ kind: "silence" });
  });

  test.each([
    ["closes the connection", "exits-and-closes"],
    ["refuses it as shutting down", "exits-shutting-down"],
  ] as const)(
    "a helper of this state directory that exits during the switch %s and is replaced, with its owned feed",
    async (_name, noReply) => {
      const { deps, calls, host } = fakeMicHost({
        running: { pid: 7000, feed: other },
        feedOwned: true,
        noReply: (request, pid) =>
          pid === 7000 && request.action === "switch" ? noReply : undefined,
      });
      const result = await ensureMicHelperWithSource(
        { udid, source: { kind: "silence" }, forceBuild: false },
        deps,
      );
      expect(result).toEqual({ shmName, spawnedPid: 5000 });
      expect(calls.spawned.map(({ pid, source, arg }) => ({ pid, source, arg }))).toEqual([
        { pid: 5000, source: "file", arg: other.arg },
      ]);
      expect(calls.stopped).toEqual([7000]);
      expect(host.pidFile).toBe(5000);
      expect(host.serving?.feed).toEqual({ kind: "silence" });
    },
  );

  test("a helper of this state directory that closes the connection and lives is not stopped or replaced", async () => {
    const { deps, calls, host } = fakeMicHost({
      running: { pid: 7000, feed: other },
      feedOwned: true,
      noReply: (request) => (request.action === "switch" ? "closes" : undefined),
    });
    await expect(
      ensureMicHelperWithSource({ udid, source: { kind: "silence" }, forceBuild: false }, deps),
    ).rejects.toThrow("socket closed");
    expect(calls.stopped).toEqual([]);
    expect(calls.spawned).toEqual([]);
    expect(host.pidFile).toBe(7000);
    expect(host.serving).toMatchObject({ pid: 7000, feed: other });
  });

  test("an owner that does not answer fails the enable", async () => {
    const { deps, calls, host } = fakeMicHost({ earlyExit: 3 });
    await expect(
      ensureMicHelperWithSource({ udid, source: { kind: "silence" }, forceBuild: false }, deps),
    ).rejects.toThrow(
      `Another mic helper owns the microphone of ${udid} and could not be replaced: ` +
        "it does not answer (mic helper socket not found).",
    );
    // One more start, in case the owner exited. It finds an owner again.
    expect(calls.spawned).toHaveLength(2);
    expect(calls.recorded).toEqual([]);
    expect(host.pidFile).toBeNull();
  });

  test("another early exit fails the enable and records no PID", async () => {
    const { deps, calls, host } = fakeMicHost({ earlyExit: 1 });
    await expect(
      ensureMicHelperWithSource({ udid, source: { kind: "silence" }, forceBuild: false }, deps),
    ).rejects.toThrow("mic helper exited early (status 1) — see log at /stub/mic.log");
    expect(calls.recorded).toEqual([]);
    expect(host.pidFile).toBeNull();
    expect(actionsOf(calls.commands)).toEqual([]);
  });
});

describe("the stream selection token of an enable", () => {
  const udid = randomUUID().toUpperCase();
  const shmName = micShmNameForUdid(udid);
  const stream: ResolvedMicSource = { kind: "stream" };

  test("a new helper that starts with the stream source gets an explicit switch for its token", async () => {
    const { deps, calls, host } = fakeMicHost();
    const result = await ensureMicHelperWithSource(
      { udid, source: stream, forceBuild: false },
      deps,
    );
    expect(calls.spawned.map((s) => s.source)).toEqual(["stream"]);
    expect(actionsOf(calls.commands)).toEqual(["status", "switch"]);
    // The token is the one of the switch, not the one that the helper made when it started.
    expect(result).toEqual({
      shmName,
      spawnedPid: 5000,
      streamSelection: `${host.serving!.instance}-2`,
    });
  });

  test("a reused helper gives the token of this call's switch", async () => {
    const { deps, calls, host } = fakeMicHost({ running: { pid: 4000, feed: stream } });
    const first = await ensureMicHelperWithSource(
      { udid, source: stream, forceBuild: false },
      deps,
    );
    const second = await ensureMicHelperWithSource(
      { udid, source: stream, forceBuild: false },
      deps,
    );
    expect(first).toEqual({
      shmName,
      spawnedPid: null,
      streamSelection: `${host.serving!.instance}-2`,
    });
    expect(second.streamSelection).toBe(`${host.serving!.instance}-3`);
    expect(calls.spawned).toEqual([]);
    expect(calls.recorded).toEqual([]);
  });

  test("a replacement that carried a feed gives the token of the switch to stream", async () => {
    const { deps, host } = fakeMicHost({
      running: {
        pid: 4000,
        status: { ok: true, protocol: 1, source: "file", arg: "/stub/old.wav", loop: true },
      },
    });
    const result = await ensureMicHelperWithSource(
      { udid, source: stream, forceBuild: false },
      deps,
    );
    expect(result).toEqual({
      shmName,
      spawnedPid: 5000,
      streamSelection: `${host.serving!.instance}-1`,
    });
  });

  test("a stream switch without a token fails the enable and gives the feed back", async () => {
    const keep: ResolvedMicSource = { kind: "file", arg: "/stub/keep.wav", loop: true };
    const reused = fakeMicHost({ running: { pid: 4000, feed: keep }, omitToken: true });
    await expect(
      ensureMicHelperWithSource({ udid, source: stream, forceBuild: false }, reused.deps),
    ).rejects.toThrow("mic helper did not report the stream selection of its switch");
    expect(reused.host.serving?.feed).toEqual(keep);
    expect(reused.calls.stopped).toEqual([]);

    const spawned = fakeMicHost({ omitToken: true });
    await expect(
      ensureMicHelperWithSource({ udid, source: stream, forceBuild: false }, spawned.deps),
    ).rejects.toThrow("mic helper did not report the stream selection of its switch");
    expect(spawned.calls.stopped).toEqual([null, 5000]);
    expect(spawned.host.serving).toBeNull();
  });
});

describe("a failed publication after a switch of a reused helper", () => {
  const keep: ResolvedMicSource = { kind: "file", arg: "/stub/keep.wav", loop: true };

  test("rollback switches a reused helper back to its previous selection and does not stop it", async () => {
    const udid = randomUUID().toUpperCase();
    const { capability, calls, host } = fakeMicHost({ running: { pid: 4000, feed: keep } });
    const prepared = await capability.setEnabled({
      udid,
      bundleId: null,
      enabled: true,
      options: { kind: "stream" },
    });
    expect(host.serving?.feed).toEqual({ kind: "stream" });
    expect(typeof prepared?.rollback).toBe("function");

    await prepared!.rollback!(new Error("publication failed"));

    expect(switchesOf(calls.commands)).toEqual([
      { action: "switch", source: "stream" },
      { action: "switch", source: "file", arg: "/stub/keep.wav", loop: true },
    ]);
    expect(host.serving).toMatchObject({ pid: 4000, feed: keep });
    expect(calls.stopped).toEqual([]);
    expect(calls.killed).toEqual([]);
    expect(host.pidFile).toBe(4000);
  });

  test("rollback reports a helper that refuses the previous selection", async () => {
    const udid = randomUUID().toUpperCase();
    const { capability } = fakeMicHost({
      running: { pid: 4000, feed: keep },
      rejectSwitch: (command) => (command.source === "file" ? "audio file not found" : undefined),
    });
    const prepared = await capability.setEnabled({
      udid,
      bundleId: null,
      enabled: true,
      options: { kind: "stream" },
    });
    await expect(prepared!.rollback!(new Error("publication failed"))).rejects.toThrow(
      `Could not restore the previous mic source file on ${udid}: audio file not found`,
    );
  });

  test("no rollback when the selection did not change, or when default arming joined the helper", async () => {
    const udid = randomUUID().toUpperCase();
    const same = fakeMicHost({ running: { pid: 4000, feed: keep } });
    const again = await same.capability.setEnabled({
      udid,
      bundleId: null,
      enabled: true,
      options: { kind: "file", arg: "/stub/keep.wav", loop: "1" },
    });
    expect(again?.rollback).toBeUndefined();

    const joined = fakeMicHost({ running: { pid: 4000, feed: keep }, feedOwned: true });
    const defaults = await joined.capability.setEnabled({
      udid,
      bundleId: null,
      enabled: true,
      options: {},
    });
    expect(defaults?.rollback).toBeUndefined();
  });

  // The whole path: the manager fails to publish (simctl refuses), and runs the rollback.
  test("enableMic restores a reused helper, and stops a new one, when publication fails", async () => {
    const state = useTempStateDir();
    const dylib = join(state.dir, "libSimMicInjector.dylib");
    writeFileSync(dylib, "");
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      await withShimsAsync({ xcrun: EXIT_1_SHIM }, async () => {
        const reusedUdid = randomUUID().toUpperCase();
        const reused = fakeMicHost({ running: { pid: 4000, feed: keep } });
        await expect(
          enableMic(
            reusedUdid,
            { source: { kind: "stream" } },
            { ...reused.deps, locateDylib: () => dylib },
          ),
        ).rejects.toThrow();
        expect(switchesOf(reused.calls.commands)).toEqual([
          { action: "switch", source: "stream" },
          { action: "switch", source: "file", arg: "/stub/keep.wav", loop: true },
        ]);
        expect(reused.host.serving).toMatchObject({ pid: 4000, feed: keep });
        expect(reused.calls.stopped).toEqual([]);

        const spawnedUdid = randomUUID().toUpperCase();
        const spawned = fakeMicHost();
        await expect(
          enableMic(
            spawnedUdid,
            { source: { kind: "stream" } },
            { ...spawned.deps, locateDylib: () => dylib },
          ),
        ).rejects.toThrow();
        expect(spawned.calls.stopped).toEqual([null, 5000]);
        expect(spawned.host.serving).toBeNull();
      });
    } finally {
      logged.mockRestore();
      state.restore();
    }
  });
});

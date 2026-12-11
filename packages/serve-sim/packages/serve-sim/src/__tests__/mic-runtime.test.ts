import { describe, expect, test } from "bun:test";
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

import { micHelperPidFile, micHelperSocketFile, type MicHelperReply } from "../mic-helper";
import {
  createMicCapability,
  ensureMicHelperWithSource,
  MIC_HELPER_PROTOCOL,
  MIC_HELPER_REVISION,
  micCapability,
  micShmNameForUdid,
  stopExistingMicHelper,
  type MicRuntimeDeps,
} from "../mic-runtime";
import { hasProcessExited } from "../process-utils";
import { useTempStateDir } from "./helpers";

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

  test("stopExistingMicHelper kills a helper that ignores SIGTERM and cleans up its files", async () => {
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

      stopExistingMicHelper(udid, () => "serve-sim-mic-helper");

      expect(hasProcessExited(helper.pid!)).toBe(true);
      expect(existsSync(micHelperPidFile(udid))).toBe(false);
      expect(existsSync(micHelperSocketFile(udid))).toBe(false);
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

  test("setEnabled({ enabled: false }) stops the running helper and returns null", async () => {
    const udid = randomUUID().toUpperCase();
    const state = useTempStateDir();
    const binDir = mkdtempSync(join(tmpdir(), "mic-runtime-helper-"));
    const helperBin = join(binDir, "serve-sim-mic-helper");
    symlinkSync("/bin/sh", helperBin);
    const helper = spawn(helperBin, ["-c", "echo ready; while :; do sleep 0.1; done"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    try {
      await new Promise((resolve) => helper.stdout!.once("data", resolve));
      mkdirSync(dirname(micHelperPidFile(udid)), { recursive: true });
      writeFileSync(micHelperPidFile(udid), String(helper.pid));
      writeFileSync(micHelperSocketFile(udid), "");

      const result = await micCapability.setEnabled({
        udid,
        bundleId: null,
        options: {},
        enabled: false,
      });

      expect(result).toBeNull();
      expect(hasProcessExited(helper.pid!)).toBe(true);
      expect(existsSync(micHelperPidFile(udid))).toBe(false);
      expect(existsSync(micHelperSocketFile(udid))).toBe(false);
    } finally {
      helper.kill("SIGKILL");
      rmSync(binDir, { recursive: true, force: true });
      try {
        unlinkSync(micHelperSocketFile(udid));
      } catch {}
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

    // Reusing an already-running helper omits rollback so a failed publish never kills an existing feed.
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

  test("ensureMicHelperWithSource rebuilds and replaces a running helper on forceBuild", async () => {
    const udid = randomUUID().toUpperCase();
    const events: string[] = [];

    // Failed rebuild leaves the running helper untouched.
    await expect(
      ensureMicHelperWithSource(
        { udid, source: { kind: "silence" }, forceBuild: true },
        {
          isAlive: () => true,
          buildHelper: () => {
            events.push("build-fail");
            throw new Error("clang failed");
          },
          stopHelper: () => {
            events.push("stop");
          },
          spawnHelper: () => {
            events.push("spawn");
            return 1001;
          },
        },
      ),
    ).rejects.toThrow("clang failed");
    expect(events).toEqual(["build-fail"]);

    // Successful rebuild preserves the running file source when source is null, then replaces helper.
    events.length = 0;
    const spawnedArgs: Array<{ helperBin: string; source: string; arg?: string; loop?: boolean }> =
      [];
    const result = await ensureMicHelperWithSource(
      { udid, source: null, forceBuild: true },
      {
        isAlive: () => true,
        buildHelper: () => {
          events.push("build");
          return "/rebuilt/serve-sim-mic-helper";
        },
        sendCommand: async () => {
          events.push("status");
          return {
            ok: true,
            protocol: MIC_HELPER_PROTOCOL,
            helperRevision: MIC_HELPER_REVISION,
            source: "file",
            arg: "/tmp/active.wav",
            loop: true,
          };
        },
        stopHelper: () => {
          events.push("stop");
        },
        spawnHelper: (args) => {
          events.push("spawn");
          spawnedArgs.push({
            helperBin: args.helperBin,
            source: args.source,
            arg: args.arg,
            loop: args.loop,
          });
          return 2026;
        },
      },
    );

    expect(result).toEqual({ shmName: micShmNameForUdid(udid), spawnedPid: 2026 });
    expect(events).toEqual(["build", "status", "stop", "spawn", "status"]);
    expect(spawnedArgs).toEqual([
      {
        helperBin: "/rebuilt/serve-sim-mic-helper",
        source: "file",
        arg: "/tmp/active.wav",
        loop: true,
      },
    ]);
  });

  test("ensureMicHelperWithSource keeps active source on default join and hot-swaps on explicit switch", async () => {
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
      // Session default arming (source: null) queries status and preserves the active file feed.
      expect(await ensureMicHelperWithSource({ udid, source: null, forceBuild: false })).toEqual({
        shmName: micShmNameForUdid(udid),
        spawnedPid: null,
      });
      expect(received).toEqual([{ action: "status" }]);

      // When status omits source, default arming falls back to silence.
      statusReply = {
        ok: true,
        protocol: MIC_HELPER_PROTOCOL,
        helperRevision: MIC_HELPER_REVISION,
      };
      await ensureMicHelperWithSource({ udid, source: null, forceBuild: false });
      expect(received.slice(1)).toEqual([
        { action: "status" },
        { action: "switch", source: "silence" },
      ]);

      // Explicit switch checks status then sends switch command with arg and loop.
      await ensureMicHelperWithSource({
        udid,
        source: { kind: "file", arg: "/tmp/clip.wav", loop: true },
        forceBuild: false,
      });
      expect(received.slice(3)).toEqual([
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

describe("mic helper lifecycle, protocol replacement, and startup probing", () => {
  const udid = randomUUID().toUpperCase();

  function stubMic(opts: {
    alivePid?: number | null;
    status?: MicHelperReply;
    spawnedStatus?: MicHelperReply | Error;
    refusedStatusReads?: number;
    loader?: boolean;
    rejectSwitch?: string;
  }) {
    let refused = opts.refusedStatusReads ?? 0;
    let alivePid = opts.alivePid ?? null;
    let nextPid = 5000;
    const calls = {
      spawned: [] as { pid: number; source: string; arg?: string; loop?: boolean }[],
      stopped: [] as (number | null)[],
      builds: 0,
      commands: [] as object[],
    };
    const deps: MicRuntimeDeps = {
      locateDylib: () => "/stub/libSimMicInjector.dylib",
      buildDylib: () => "/stub/libSimMicInjector.dylib",
      locateHelper: () => "/stub/serve-sim-mic-helper",
      buildHelper: () => {
        calls.builds++;
        return "/stub/serve-sim-mic-helper";
      },
      assertLoaderBuilt: () => {
        if (opts.loader === false) throw new Error("Capability loader not built");
      },
      isAlive: () => alivePid !== null,
      readHelperPid: () => alivePid,
      sendCommand: async (_udid, command) => {
        calls.commands.push(command);
        const action = (command as { action: string }).action;
        if (action === "switch" && opts.rejectSwitch && alivePid !== opts.alivePid) {
          return { ok: false, error: opts.rejectSwitch };
        }
        if (action !== "status") return { ok: true };
        if (calls.spawned.length > 0 && refused > 0) {
          refused--;
          throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
        }
        if (calls.spawned.length > 0 && opts.spawnedStatus) {
          if (opts.spawnedStatus instanceof Error) throw opts.spawnedStatus;
          return opts.spawnedStatus;
        }
        return (
          opts.status ?? {
            ok: true,
            protocol: MIC_HELPER_PROTOCOL,
            helperRevision: MIC_HELPER_REVISION,
            source: "silence",
          }
        );
      },
      spawnHelper: (args) => {
        alivePid = nextPid++;
        calls.spawned.push({ pid: alivePid, source: args.source, arg: args.arg, loop: args.loop });
        return alivePid;
      },
      stopHelper: () => {
        calls.stopped.push(alivePid);
        alivePid = null;
      },
      helperStartTimeoutMs: 300,
    };
    return { capability: createMicCapability(deps), calls };
  }

  const enableFile = {
    udid,
    bundleId: null,
    enabled: true,
    options: { kind: "file", arg: "/stub/tone.wav", loop: "1" },
  };

  test("a missing capability loader fails enable before a helper starts", async () => {
    const { capability, calls } = stubMic({ loader: false });
    await expect(capability.setEnabled(enableFile)).rejects.toThrow("Capability loader not built");
    expect(calls.spawned).toEqual([]);
  });

  test("a running helper without the current protocol or helperRevision is replaced with its feed", async () => {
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
    ] satisfies MicHelperReply[]) {
      const { capability, calls } = stubMic({ alivePid: 4000, status: staleStatus });
      const prepared = await capability.setEnabled({ ...enableFile, options: {} });
      expect(calls.stopped).toEqual([4000]);
      expect(calls.spawned).toEqual([
        { pid: 5000, source: "file", arg: "/stub/old.wav", loop: true },
      ]);
      expect(calls.commands.some((c) => (c as { action: string }).action === "switch")).toBe(false);
      calls.stopped.length = 0;
      await prepared!.rollback!(new Error("publication failed"));
      expect(calls.stopped).toEqual([5000]);
    }
  });

  test("a replaced helper starts with the old feed, then switches, and keeps the old feed on failed switch", async () => {
    const { capability, calls } = stubMic({
      alivePid: 4000,
      status: {
        ok: true,
        protocol: MIC_HELPER_PROTOCOL,
        source: "file",
        arg: "/stub/old.wav",
        loop: false,
      },
      rejectSwitch: "could not decode audio file",
    });
    await expect(capability.setEnabled(enableFile)).rejects.toThrow("could not decode audio file");
    expect(calls.stopped).toEqual([4000]);
    expect(calls.spawned).toEqual([
      { pid: 5000, source: "file", arg: "/stub/old.wav", loop: false },
    ]);
    expect(calls.commands).toContainEqual({
      action: "switch",
      source: "file",
      arg: "/stub/tone.wav",
      loop: true,
    });
  });

  test("enable waits for a new helper that refuses its first status connections", async () => {
    const { capability, calls } = stubMic({ refusedStatusReads: 2 });
    const prepared = await capability.setEnabled(enableFile);
    expect(prepared).not.toBeNull();
    expect(calls.stopped).toEqual([null]);
    expect(
      calls.commands.filter((c) => (c as { action: string }).action === "status"),
    ).toHaveLength(3);
  });

  test("enable fails and stops a new helper that refuses status connections until the deadline", async () => {
    const { capability, calls } = stubMic({ refusedStatusReads: Number.POSITIVE_INFINITY });
    await expect(capability.setEnabled(enableFile)).rejects.toThrow(
      "mic helper did not report its source: connect ECONNREFUSED",
    );
    expect(calls.stopped).toEqual([null, 5000]);
  });

  test("enable fails and stops the new helper when the requested source reports initialError", async () => {
    const { capability, calls } = stubMic({
      spawnedStatus: {
        ok: true,
        protocol: MIC_HELPER_PROTOCOL,
        helperRevision: MIC_HELPER_REVISION,
        source: "silence",
        initialError: "could not decode audio file",
      },
    });
    await expect(capability.setEnabled(enableFile)).rejects.toThrow(
      "mic source file failed: could not decode audio file",
    );
    expect(calls.spawned.map((s) => s.pid)).toEqual([5000]);
    expect(calls.stopped).toEqual([null, 5000]);
  });

  test("a carried-over feed that reports initialError on replacement keeps silence instead of failing", async () => {
    const { capability, calls } = stubMic({
      alivePid: 4000,
      status: { ok: true, source: "file", arg: "/stub/gone.wav", loop: false },
      spawnedStatus: {
        ok: true,
        protocol: MIC_HELPER_PROTOCOL,
        helperRevision: MIC_HELPER_REVISION,
        source: "silence",
        initialError: "audio file not found",
      },
    });
    const prepared = await capability.setEnabled({ ...enableFile, options: {} });
    expect(prepared).not.toBeNull();
    expect(calls.stopped).toEqual([4000]);
    expect(calls.spawned).toEqual([
      { pid: 5000, source: "file", arg: "/stub/gone.wav", loop: false },
    ]);
  });

  test("a dead or stale socket during status probe falls through to helper replacement", async () => {
    const calls = { stopped: 0, spawned: 0 };
    let spawned = false;
    const capability = createMicCapability({
      locateDylib: () => "/stub/libSimMicInjector.dylib",
      locateHelper: () => "/stub/serve-sim-mic-helper",
      buildDylib: () => "/stub/libSimMicInjector.dylib",
      buildHelper: () => "/stub/serve-sim-mic-helper",
      assertLoaderBuilt: () => {},
      isAlive: () => true,
      readHelperPid: () => (spawned ? 5000 : 4000),
      sendCommand: async () => {
        if (!spawned) {
          throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
        }
        return {
          ok: true,
          protocol: MIC_HELPER_PROTOCOL,
          helperRevision: MIC_HELPER_REVISION,
          source: "file",
          arg: "/stub/tone.wav",
          loop: true,
        };
      },
      stopHelper: () => {
        calls.stopped++;
      },
      spawnHelper: () => {
        calls.spawned++;
        spawned = true;
        return 5000;
      },
    });
    const prepared = await capability.setEnabled(enableFile);
    expect(prepared).not.toBeNull();
    expect(calls.stopped).toBe(1);
    expect(calls.spawned).toBe(1);
  });
});

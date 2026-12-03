import { describe, expect, test } from "bun:test";
import { spawn } from "child_process";
import { randomUUID } from "crypto";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "fs";
import { createServer as createNetServer } from "net";
import { dirname, resolve } from "path";

import { micHelperPidFile, micHelperSocketFile } from "../mic-helper";
import {
  createMicCapability,
  ensureMicHelperWithSource,
  micCapability,
  micShmNameForUdid,
  stopExistingMicHelper,
} from "../mic-runtime";
import { hasProcessExited } from "../process-utils";
import { useTempStateDir } from "./helpers";

const POSIX_SHM_NAME_MAX = 31;

describe("mic runtime", () => {
  test("micShmNameForUdid produces a deterministic name within the POSIX 31-char limit", () => {
    const udid = "A1B2C3D4-E5F6-4789-ABCD-0123456789EF";
    const name = micShmNameForUdid(udid);
    expect(name).toMatch(/^\/serve-sim-mic-[0-9a-f]{8}$/);
    expect(name.length).toBeLessThanOrEqual(POSIX_SHM_NAME_MAX);
    expect(micShmNameForUdid(udid)).toBe(name);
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

      stopExistingMicHelper(udid);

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
        buildDylib: () => {
          built = true;
          return "/tmp/libSimMicInjector.dylib";
        },
        ensureHelper: async () => {
          ensureCalled = true;
          return micShmNameForUdid(udid);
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
      ensureHelper: async (opts) => {
        seen.push(opts);
        return micShmNameForUdid(opts.udid);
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
        buildDylib: () => {
          buildCalled = true;
          return "/tmp/libSimMicInjector.dylib";
        },
        ensureHelper: async () => {
          ensureCalled = true;
          return micShmNameForUdid(udid);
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
      ensureHelper: async (opts) => {
        seen.push(opts);
        return micShmNameForUdid(opts.udid);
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
    const helper = spawn("/bin/sh", ["-c", "echo ready; while :; do sleep 0.1; done"], {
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
      try {
        unlinkSync(micHelperSocketFile(udid));
      } catch {}
      state.restore();
    }
  }, 10_000);

  test("ensureMicHelperWithSource keeps active source on default join and hot-swaps on explicit switch", async () => {
    const udid = randomUUID().toUpperCase();
    const state = useTempStateDir();
    const socketPath = micHelperSocketFile(udid);
    try {
      unlinkSync(socketPath);
    } catch {}

    let statusReply: Record<string, unknown> = { ok: true, source: "file", arg: "/tmp/keep.wav" };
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
      expect(await ensureMicHelperWithSource({ udid, source: null, forceBuild: false })).toBe(
        micShmNameForUdid(udid),
      );
      expect(received).toEqual([{ action: "status" }]);

      // When status omits source, default arming falls back to silence.
      statusReply = { ok: true };
      await ensureMicHelperWithSource({ udid, source: null, forceBuild: false });
      expect(received.slice(1)).toEqual([
        { action: "status" },
        { action: "switch", source: "silence" },
      ]);

      // Explicit switch sends switch command with arg and loop.
      await ensureMicHelperWithSource({
        udid,
        source: { kind: "file", arg: "/tmp/clip.wav", loop: true },
        forceBuild: false,
      });
      expect(received[3]).toEqual({
        action: "switch",
        source: "file",
        arg: "/tmp/clip.wav",
        loop: true,
      });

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

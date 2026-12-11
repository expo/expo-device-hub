import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "child_process";
import { randomUUID } from "crypto";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "fs";
import { createServer as createNetServer } from "net";
import { homedir } from "os";
import { dirname, join } from "path";

import { UPLOAD_ROOT } from "../host-paths";
import {
  isMicHelperAlive,
  micHelperPidFile,
  micHelperSocketFile,
  micHookHealthError,
  readMicStatus,
  sendMicHelperCommand,
  stopMicHelper,
  type MicHookHealth,
} from "../mic-helper";
import { simMiddleware } from "../middleware";
import { useTempStateDir } from "./helpers";

const udid = randomUUID().toUpperCase();
let state: ReturnType<typeof useTempStateDir>;
let dummyHelper: ChildProcess;

beforeAll(() => {
  state = useTempStateDir();
  dummyHelper = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
  mkdirSync(dirname(micHelperPidFile(udid)), { recursive: true });
});

afterAll(() => {
  dummyHelper.kill("SIGKILL");
  try {
    unlinkSync(micHelperSocketFile(udid));
  } catch {}
  state.restore();
});

const HEALTHY_HOOKS: MicHookHealth = {
  flags: 0x4f,
  initialized: true,
  hooksBound: true,
  fakePropRead: true,
  ioProcWrapped: true,
  inputStarted: false,
  missingSymbol: false,
  strategy: "fake",
  appCount: 1,
  fakePropReadCount: 12,
  ioProcWrapCount: 2,
  lastHookPid: 4321,
};
// No app has loaded the injector yet.
const IDLE_HOOKS: MicHookHealth = {
  ...HEALTHY_HOOKS,
  flags: 0,
  initialized: false,
  hooksBound: false,
  fakePropRead: false,
  ioProcWrapped: false,
  strategy: "unknown",
  appCount: 0,
  fakePropReadCount: 0,
  ioProcWrapCount: 0,
  lastHookPid: 0,
};
const MISSING_SYMBOL_HOOKS: MicHookHealth = { ...HEALTHY_HOOKS, flags: 0x21, missingSymbol: true };
const UNBOUND_HOOKS: MicHookHealth = { ...HEALTHY_HOOKS, flags: 0x01, hooksBound: false };
const MISSING_SYMBOL_ERROR =
  "Microphone HAL hooks could not bind all CoreAudio symbols on this simulator runtime.";
const UNBOUND_ERROR =
  "Microphone HAL hooks initialized without binding CoreAudio symbols on this simulator runtime.";

/** Runs `fn` while a fake helper answers every command on the control socket with `reply`. */
async function withHelperReply<T>(reply: object, fn: () => Promise<T>): Promise<T> {
  const socketPath = micHelperSocketFile(udid);
  try {
    unlinkSync(socketPath);
  } catch {}
  const server = createNetServer((socket) => {
    socket.once("data", () => socket.end(JSON.stringify(reply) + "\n"));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  writeFileSync(micHelperPidFile(udid), String(dummyHelper.pid));
  try {
    return await fn();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      unlinkSync(socketPath);
    } catch {}
    try {
      unlinkSync(micHelperPidFile(udid));
    } catch {}
  }
}

async function requestStatus(path: string, init?: RequestInit): Promise<Response> {
  const middleware = simMiddleware({ basePath: "/", proxyHelpers: true });
  const response = await middleware(new Request(`http://localhost${path}`, init));
  if (!response) throw new Error(`Unhandled request: ${path}`);
  return response;
}

describe("mic status", () => {
  test("micHelperSocketFile stays well under macOS 104-char sun_path limit", () => {
    const socketPath = micHelperSocketFile(udid);
    expect(socketPath).toMatch(/^\/tmp\/serve-sim-mic-[0-9a-f]{12}\.sock$/);
    expect(Buffer.byteLength(socketPath, "utf8")).toBeLessThan(104);
  });

  test("treats a malformed pid file as a stopped helper", async () => {
    writeFileSync(micHelperPidFile(udid), "not-a-pid");

    expect(isMicHelperAlive(udid)).toBe(false);
    expect(await readMicStatus(udid)).toEqual({ udid, alive: false });
  });

  test("decodes split UTF-8, preserves hookHealth, and prevents spoofing udid/alive/helperPid", async () => {
    const socketPath = micHelperSocketFile(udid);
    try {
      unlinkSync(socketPath);
    } catch {}

    const hookHealth = {
      flags: 0x4f,
      initialized: true,
      hooksBound: true,
      fakePropRead: true,
      ioProcWrapped: true,
      inputStarted: false,
      missingSymbol: false,
      strategy: "fake",
      appCount: 1,
      fakePropReadCount: 12,
      ioProcWrapCount: 2,
      lastHookPid: 4321,
    };

    const reply = Buffer.from(
      JSON.stringify({
        ok: true,
        connected: true,
        source: "file",
        playbackState: "playing",
        arg: "/tmp/zażółć.wav",
        loop: true,
        writeFrame: 9600,
        hookHealth,
        alive: false,
        udid: "wrong-device",
        helperPid: 0,
      }) + "\n",
    );
    const split = reply.indexOf(Buffer.from("ż")) + 1;

    const server = createNetServer((socket) => {
      socket.once("data", () => {
        socket.write(reply.subarray(0, split));
        socket.end(reply.subarray(split));
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
    writeFileSync(micHelperPidFile(udid), String(dummyHelper.pid));

    try {
      expect(await readMicStatus(udid)).toEqual({
        ok: true,
        connected: true,
        source: "file",
        playbackState: "playing",
        arg: "/tmp/zażółć.wav",
        loop: true,
        writeFrame: 9600,
        hookHealth,
        udid,
        alive: true,
        helperPid: dummyHelper.pid,
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      try {
        unlinkSync(socketPath);
      } catch {}
      try {
        unlinkSync(micHelperPidFile(udid));
      } catch {}
    }
  });

  test("reports socket errors in readMicStatus and rejects sendMicHelperCommand when socket is missing", async () => {
    const missingUdid = randomUUID().toUpperCase();
    await expect(sendMicHelperCommand(missingUdid, { action: "status" })).rejects.toThrow(
      "mic helper socket not found",
    );

    const socketPath = micHelperSocketFile(udid);
    try {
      unlinkSync(socketPath);
    } catch {}
    // Create a stale regular file at the socket path so existsSync is true, but connect fails.
    writeFileSync(socketPath, "");
    writeFileSync(micHelperPidFile(udid), String(dummyHelper.pid));

    try {
      const status = await readMicStatus(udid);
      expect(status.udid).toBe(udid);
      expect(status.alive).toBe(true);
      expect(status.helperPid).toBe(dummyHelper.pid);
      expect(typeof status.error).toBe("string");
      expect(status.error!.length).toBeGreaterThan(0);
    } finally {
      try {
        unlinkSync(socketPath);
      } catch {}
      try {
        unlinkSync(micHelperPidFile(udid));
      } catch {}
    }
  });

  test("stopMicHelper cleans up stale pid and socket files", async () => {
    const staleUdid = randomUUID().toUpperCase();
    const pidFile = micHelperPidFile(staleUdid);
    const socketPath = micHelperSocketFile(staleUdid);
    mkdirSync(dirname(pidFile), { recursive: true });
    writeFileSync(pidFile, "not-a-pid");
    writeFileSync(socketPath, "");

    stopMicHelper(staleUdid);

    expect(existsSync(pidFile)).toBe(false);
    expect(existsSync(socketPath)).toBe(false);
    expect(isMicHelperAlive(staleUdid)).toBe(false);
    expect(await readMicStatus(staleUdid)).toEqual({ udid: staleUdid, alive: false });
  });

  test("stopMicHelper spares an unrelated live process on PID reuse and cleans stale files", () => {
    const reusedUdid = randomUUID().toUpperCase();
    const pidFile = micHelperPidFile(reusedUdid);
    const socketPath = micHelperSocketFile(reusedUdid);
    mkdirSync(dirname(pidFile), { recursive: true });
    writeFileSync(pidFile, String(dummyHelper.pid));
    writeFileSync(socketPath, "");

    // dummyHelper runs /bin/sleep, not serve-sim-mic-helper.
    stopMicHelper(reusedUdid);

    expect(existsSync(pidFile)).toBe(false);
    expect(existsSync(socketPath)).toBe(false);
    expect(() => process.kill(dummyHelper.pid!, 0)).not.toThrow();
  });

  test("stopMicHelper keeps files and throws when process inspection fails on a live pid", () => {
    const unknownUdid = randomUUID().toUpperCase();
    const pidFile = micHelperPidFile(unknownUdid);
    const socketPath = micHelperSocketFile(unknownUdid);
    mkdirSync(dirname(pidFile), { recursive: true });
    writeFileSync(pidFile, String(dummyHelper.pid));
    writeFileSync(socketPath, "");

    try {
      expect(() =>
        stopMicHelper(unknownUdid, () => {
          throw new Error("ps failed");
        }),
      ).toThrow(/Could not check whether pid/);
      expect(existsSync(pidFile)).toBe(true);
      expect(existsSync(socketPath)).toBe(true);
      expect(() => process.kill(dummyHelper.pid!, 0)).not.toThrow();
    } finally {
      try {
        unlinkSync(pidFile);
      } catch {}
      try {
        unlinkSync(socketPath);
      } catch {}
    }
  });

  test("micHookHealthError names a hook failure and stays quiet when hooks are healthy", () => {
    expect(micHookHealthError(MISSING_SYMBOL_HOOKS)).toBe(MISSING_SYMBOL_ERROR);
    expect(micHookHealthError(UNBOUND_HOOKS)).toBe(UNBOUND_ERROR);
    // A missing symbol is the more specific cause, so it wins when both are set.
    expect(micHookHealthError({ ...UNBOUND_HOOKS, missingSymbol: true })).toBe(
      MISSING_SYMBOL_ERROR,
    );
    expect(micHookHealthError(HEALTHY_HOOKS)).toBeUndefined();
    expect(micHookHealthError(IDLE_HOOKS)).toBeUndefined();
    expect(micHookHealthError(undefined)).toBeUndefined();
    // Malformed payloads from a misbehaving socket must not throw or falsely report a failure.
    for (const malformed of [null, "bad", 42, [], {}]) {
      expect(micHookHealthError(malformed as unknown as MicHookHealth)).toBeUndefined();
    }
  });

  test("readMicStatus adds hookHealthError when the hooks failed", async () => {
    for (const [hookHealth, hookHealthError] of [
      [MISSING_SYMBOL_HOOKS, MISSING_SYMBOL_ERROR],
      [UNBOUND_HOOKS, UNBOUND_ERROR],
    ] as const) {
      const status = await withHelperReply({ ok: true, source: "silence", hookHealth }, () =>
        readMicStatus(udid),
      );
      expect(status).toEqual({
        ok: true,
        source: "silence",
        hookHealth,
        hookHealthError,
        udid,
        alive: true,
        helperPid: dummyHelper.pid,
      });
      // A hook failure is not a helper transport error.
      expect(status.error).toBeUndefined();
    }
  });

  test("readMicStatus omits hookHealthError when the hooks are healthy or idle", async () => {
    for (const hookHealth of [HEALTHY_HOOKS, IDLE_HOOKS, undefined]) {
      // The helper cannot set the field: it derives from hookHealth only.
      const reply = { ok: true, source: "stream", hookHealthError: "spoofed", hookHealth };
      const status = await withHelperReply(reply, () => readMicStatus(udid));
      expect(status).not.toHaveProperty("hookHealthError");
      expect(status).toMatchObject({ udid, alive: true, source: "stream" });
    }
  });
});

describe("GET /helper/<udid>/mic/status", () => {
  test("serves a stopped helper without opening a simulator session", async () => {
    const response = await requestStatus(`/helper/${udid}/mic/status`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ udid, alive: false });
  });

  test("serves a running helper with its hook-health failure", async () => {
    const reply = { ok: true, connected: true, source: "file", hookHealth: MISSING_SYMBOL_HOOKS };
    await withHelperReply(reply, async () => {
      const response = await requestStatus(`/helper/${udid}/mic/status`);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        ...reply,
        hookHealthError: MISSING_SYMBOL_ERROR,
        udid,
        alive: true,
        helperPid: dummyHelper.pid,
      });
    });
  });

  test("serves a running helper with healthy hooks and no hookHealthError", async () => {
    const reply = { ok: true, source: "silence", hookHealth: HEALTHY_HOOKS };
    await withHelperReply(reply, async () => {
      const body = await (await requestStatus(`/helper/${udid}/mic/status`)).json();
      expect(body).toEqual({ ...reply, udid, alive: true, helperPid: dummyHelper.pid });
      // Lowercase UDIDs normalize to uppercase so they resolve the same helper socket.
      const lowerBody = await (
        await requestStatus(`/helper/${udid.toLowerCase()}/mic/status`)
      ).json();
      expect(lowerBody).toEqual({ ...reply, udid, alive: true, helperPid: dummyHelper.pid });
    });
  });

  test("reduces external and simulator-container file paths to their basename while preserving staged upload paths", async () => {
    const externalPath = "/Users/example/Music/private-clip.wav";
    await withHelperReply(
      { ok: true, source: "file", arg: externalPath, loop: false, playbackState: "armed" },
      async () => {
        const body = await (await requestStatus(`/helper/${udid}/mic/status`)).json();
        expect(body).toEqual({
          ok: true,
          source: "file",
          arg: "private-clip.wav",
          loop: false,
          playbackState: "armed",
          udid,
          alive: true,
          helperPid: dummyHelper.pid,
        });
      },
    );

    const simulatorPath = join(
      homedir(),
      "Library",
      "Developer",
      "CoreSimulator",
      "Devices",
      udid,
      "data",
      "Documents",
      "recording.wav",
    );
    await withHelperReply(
      { ok: true, source: "file", arg: simulatorPath, loop: false, playbackState: "armed" },
      async () => {
        const body = await (await requestStatus(`/helper/${udid}/mic/status`)).json();
        expect(body).toEqual({
          ok: true,
          source: "file",
          arg: "recording.wav",
          loop: false,
          playbackState: "armed",
          udid,
          alive: true,
          helperPid: dummyHelper.pid,
        });
      },
    );

    const stagedPath = join(UPLOAD_ROOT, "test-session", "staged-clip.wav");
    await withHelperReply(
      { ok: true, source: "file", arg: stagedPath, loop: true, playbackState: "playing" },
      async () => {
        const body = await (await requestStatus(`/helper/${udid}/mic/status`)).json();
        expect(body).toEqual({
          ok: true,
          source: "file",
          arg: stagedPath,
          loop: true,
          playbackState: "playing",
          udid,
          alive: true,
          helperPid: dummyHelper.pid,
        });
      },
    );
  });

  test("rejects writes and malformed device IDs", async () => {
    const writeResponse = await requestStatus(`/helper/${udid}/mic/status`, { method: "POST" });
    expect(writeResponse.status).toBe(405);
    expect(writeResponse.headers.get("allow")).toBe("GET");
    expect(writeResponse.headers.get("cache-control")).toBe("no-store");
    expect(await writeResponse.json()).toEqual({ error: "method_not_allowed" });

    const invalidResponse = await requestStatus("/helper/not-a-udid/mic/status");
    expect(invalidResponse.status).toBe(400);
    expect(invalidResponse.headers.get("cache-control")).toBe("no-store");
    expect(await invalidResponse.json()).toEqual({ error: "invalid_device" });
  });
});

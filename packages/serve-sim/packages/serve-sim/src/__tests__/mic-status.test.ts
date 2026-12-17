import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { spawn, type ChildProcess } from "child_process";
import { randomUUID } from "crypto";
import { existsSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from "fs";
import { createServer as createNetServer } from "net";
import { homedir } from "os";
import { dirname, join } from "path";

import { UPLOAD_ROOT } from "../host-paths";
import * as micHelper from "../capabilities/mic/helper";
import {
  isMicHelperAlive,
  isMicHelperConnectionClosedError,
  isMicHelperSocketDownError,
  micHelperPidFile,
  micHelperSocketFile,
  micHookHealthError,
  micShmNameForUdid,
  readMicStatus,
  sendMicHelperCommand,
  stopMicHelper,
  type MicHookHealth,
} from "../capabilities/mic/helper";
import { simMiddleware } from "../middleware";
import { hasProcessExited } from "../process-utils";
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
/** What a remote viewer gets of `hookHealth`: `lastHookPid` is the process of an app on the host. */
function viewerHookHealth({ lastHookPid: _pid, ...health }: MicHookHealth) {
  return health;
}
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

async function requestStatus(
  path: string,
  init?: RequestInit,
  options?: Parameters<typeof simMiddleware>[0],
): Promise<Response> {
  const middleware = simMiddleware({ basePath: "/", proxyHelpers: true, ...options });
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

  test("the pid file and the socket path do not depend on the case of the UDID", () => {
    expect(micHelperPidFile(udid.toLowerCase())).toBe(micHelperPidFile(udid));
    expect(micHelperSocketFile(udid.toLowerCase())).toBe(micHelperSocketFile(udid));
  });

  test("a live helper whose socket file is absent for a moment is still alive", async () => {
    const gapUdid = randomUUID().toUpperCase();
    const socketPath = micHelperSocketFile(gapUdid);
    writeFileSync(micHelperPidFile(gapUdid), String(dummyHelper.pid));
    const server = createNetServer((socket) => {
      socket.once("data", () => socket.end(JSON.stringify({ ok: true, source: "silence" }) + "\n"));
    });
    try {
      // The socket path is absent at the first check and present at a later one.
      const pauses: number[] = [];
      expect(
        isMicHelperAlive(gapUdid, (ms) => {
          pauses.push(ms);
          if (pauses.length === 2) writeFileSync(socketPath, "");
        }),
      ).toBe(true);
      expect(pauses).toHaveLength(2);
      unlinkSync(socketPath);

      const pending = readMicStatus(gapUdid);
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, resolve);
      });
      expect(await pending).toEqual({
        ok: true,
        source: "silence",
        udid: gapUdid,
        alive: true,
        helperPid: dummyHelper.pid,
      });

      // A socket path that stays absent means that no helper serves the device.
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(socketPath, { force: true });
      expect(isMicHelperAlive(gapUdid, () => {})).toBe(false);
      expect(await readMicStatus(gapUdid)).toEqual({ udid: gapUdid, alive: false });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(socketPath, { force: true });
      unlinkSync(micHelperPidFile(gapUdid));
    }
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

  // A helper that exits closes the connections of the requests that it has not answered. That is
  // not the error of a socket that nothing serves: the process that closed it can still live.
  test("a connection that closes before a reply gives its own error, apart from a socket that is down", async () => {
    const closedUdid = randomUUID().toUpperCase();
    const socketPath = micHelperSocketFile(closedUdid);
    const server = createNetServer((socket) => {
      socket.once("data", () => socket.destroy());
    });
    await new Promise<void>((resolve) => {
      server.listen(socketPath, resolve);
    });
    try {
      const closed = await sendMicHelperCommand(closedUdid, { action: "status" }).catch(
        (error: unknown) => error,
      );
      expect(closed).toBeInstanceOf(Error);
      expect((closed as Error).message).toBe("socket closed");
      expect(isMicHelperConnectionClosedError(closed)).toBe(true);
      expect(isMicHelperSocketDownError(closed)).toBe(false);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      rmSync(socketPath, { force: true });
    }

    const down = await sendMicHelperCommand(closedUdid, { action: "status" }).catch(
      (error: unknown) => error,
    );
    expect(isMicHelperSocketDownError(down)).toBe(true);
    expect(isMicHelperConnectionClosedError(down)).toBe(false);
    expect(isMicHelperConnectionClosedError(new Error("helper timeout"))).toBe(false);
  });

  // The socket path can belong to a live helper that another serve-sim started. Only a helper
  // removes it.
  test("stopMicHelper removes a stale pid file and leaves the socket path", async () => {
    const staleUdid = randomUUID().toUpperCase();
    const pidFile = micHelperPidFile(staleUdid);
    const socketPath = micHelperSocketFile(staleUdid);
    mkdirSync(dirname(pidFile), { recursive: true });
    writeFileSync(pidFile, "not-a-pid");
    writeFileSync(socketPath, "");

    try {
      stopMicHelper(staleUdid);

      expect(existsSync(pidFile)).toBe(false);
      expect(existsSync(socketPath)).toBe(true);
      expect(isMicHelperAlive(staleUdid)).toBe(false);
      expect(await readMicStatus(staleUdid)).toEqual({ udid: staleUdid, alive: false });
    } finally {
      rmSync(socketPath, { force: true });
    }
  });

  test("stopMicHelper spares an unrelated live process on PID reuse and removes the pid file", () => {
    const reusedUdid = randomUUID().toUpperCase();
    const pidFile = micHelperPidFile(reusedUdid);
    mkdirSync(dirname(pidFile), { recursive: true });
    writeFileSync(pidFile, String(dummyHelper.pid));

    // dummyHelper runs /bin/sleep, not serve-sim-mic-helper.
    stopMicHelper(reusedUdid);

    expect(existsSync(pidFile)).toBe(false);
    expect(() => process.kill(dummyHelper.pid!, 0)).not.toThrow();
  });

  // The helper of every Simulator has the same binary name. Only the ring name and the socket
  // path in its arguments name the device.
  test("stopMicHelper spares the mic helper of another device on PID reuse", () => {
    const reusedUdid = randomUUID().toUpperCase();
    const otherUdid = randomUUID().toUpperCase();
    const pidFile = micHelperPidFile(reusedUdid);
    mkdirSync(dirname(pidFile), { recursive: true });
    const commandOf = (device: string) => ({
      comm: "/opt/serve-sim/dist/simmic/serve-sim-mic-helper",
      args:
        `/opt/serve-sim/dist/simmic/serve-sim-mic-helper --shm ${micShmNameForUdid(device)} ` +
        `--socket ${micHelperSocketFile(device)} --source silence`,
    });

    writeFileSync(pidFile, String(dummyHelper.pid));
    stopMicHelper(reusedUdid, () => commandOf(otherUdid));
    expect(existsSync(pidFile)).toBe(false);
    // Signal 0 also reaches a child that was killed and not yet reaped, so ask `ps`.
    expect(hasProcessExited(dummyHelper.pid!)).toBe(false);

    // The same process with this device's arguments is the helper, and gets the signal.
    const own = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
    try {
      writeFileSync(pidFile, String(own.pid));
      stopMicHelper(reusedUdid, () => commandOf(reusedUdid));
      expect(existsSync(pidFile)).toBe(false);
      expect(hasProcessExited(own.pid!)).toBe(true);
    } finally {
      own.kill("SIGKILL");
    }
  });

  // After PID reuse, the PID can be a shell whose arguments quote the helper's command line,
  // with this device's ring and socket. `ps -o comm=` shows that the program is the shell.
  test("stopMicHelper spares a shell whose arguments name the helper of this device", () => {
    const reusedUdid = randomUUID().toUpperCase();
    const pidFile = micHelperPidFile(reusedUdid);
    mkdirSync(dirname(pidFile), { recursive: true });
    const helperLine =
      `/opt/serve-sim/dist/simmic/serve-sim-mic-helper --shm ${micShmNameForUdid(reusedUdid)} ` +
      `--socket ${micHelperSocketFile(reusedUdid)} --source silence`;
    const shell = spawn("/bin/sh", ["-c", `while :; do sleep 0.1; done; : ${helperLine}`], {
      stdio: "ignore",
    });
    try {
      writeFileSync(pidFile, String(shell.pid));
      // The real `ps`, with no stand-in.
      stopMicHelper(reusedUdid);
      expect(existsSync(pidFile)).toBe(false);
      expect(hasProcessExited(shell.pid!)).toBe(false);

      // A stand-in reader: the program is the helper only when `comm` says so.
      writeFileSync(pidFile, String(shell.pid));
      stopMicHelper(reusedUdid, () => ({ comm: "/bin/sh", args: `/bin/sh -c ${helperLine}` }));
      expect(existsSync(pidFile)).toBe(false);
      expect(hasProcessExited(shell.pid!)).toBe(false);
    } finally {
      shell.kill("SIGKILL");
    }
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
        hookHealth: viewerHookHealth(MISSING_SYMBOL_HOOKS),
        hookHealthError: MISSING_SYMBOL_ERROR,
        udid,
        alive: true,
      });
    });
  });

  test("serves a running helper with healthy hooks and no hookHealthError", async () => {
    const reply = { ok: true, source: "silence", hookHealth: HEALTHY_HOOKS };
    await withHelperReply(reply, async () => {
      const body = await (await requestStatus(`/helper/${udid}/mic/status`)).json();
      const shown = { ...reply, hookHealth: viewerHookHealth(HEALTHY_HOOKS) };
      expect(body).toEqual({ ...shown, udid, alive: true });
      // The helper's file names do not depend on the case of the UDID, so a lowercase UDID
      // reads the same helper. The reply has the UDID as the client wrote it.
      const lower = udid.toLowerCase();
      const lowerBody = await (await requestStatus(`/helper/${lower}/mic/status`)).json();
      expect(lowerBody).toEqual({ ...shown, udid: lower, alive: true });
    });
  });

  // The route is open to every viewer of the preview. `arg` is tested below.
  test("serves only the fields that a remote viewer can read", async () => {
    const shown = {
      ok: true,
      connected: false,
      source: "stream",
      playbackState: "idle",
      loop: false,
      writeFrame: 4800,
      // `lastHookPid` is the process of an app on the host.
      hookHealth: viewerHookHealth(HEALTHY_HOOKS),
      protocol: 2,
      helperRevision: 2,
    };
    const reply = {
      ...shown,
      hookHealth: HEALTHY_HOOKS,
      // A process of the host, and the secret part of the stream selection token.
      pid: dummyHelper.pid,
      helperInstance: "0123456789abcdef",
      // Only the client whose action selected the stream gets the token.
      streamSelection: "0123456789abcdef-3",
      // Only serve-sim reads this, when it starts a helper.
      initialError: "audio file not found: /Users/example/Music/private-clip.wav",
      logPath: "/Users/example/.serve-sim/simmic/helper.log",
    };
    await withHelperReply(reply, async () => {
      // The CLI on the host reads everything.
      expect(await readMicStatus(udid)).toMatchObject({
        pid: dummyHelper.pid,
        helperPid: dummyHelper.pid,
        helperInstance: reply.helperInstance,
        streamSelection: reply.streamSelection,
        initialError: reply.initialError,
      });

      const response = await requestStatus(`/helper/${udid}/mic/status`);
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(JSON.parse(text)).toEqual({ ...shown, udid, alive: true });
      expect(text).not.toContain("/Users/example");
    });
  });

  test("takes host paths out of error and playbackError", async () => {
    const reply = {
      ok: true,
      source: "file",
      playbackState: "ended",
      playbackError: `could not decode ${join(homedir(), "Music", "private-clip.wav")}: bad data`,
      error: "audio file not found: /Volumes/Studio/voice-takes/take-1.wav",
    };
    await withHelperReply(reply, async () => {
      const text = await (await requestStatus(`/helper/${udid}/mic/status`)).text();
      expect(JSON.parse(text)).toEqual({
        ...reply,
        playbackError: "could not decode private-clip.wav: bad data",
        error: "audio file not found: take-1.wav",
        udid,
        alive: true,
      });
      expect(text).not.toContain(homedir());
      expect(text).not.toContain("/Volumes");
    });
  });

  test("takes the socket path out of the error of a live helper that does not answer", async () => {
    const socketPath = micHelperSocketFile(udid);
    rmSync(socketPath, { force: true });
    // A regular file at the socket path: the path exists, and the connection fails.
    writeFileSync(socketPath, "");
    writeFileSync(micHelperPidFile(udid), String(dummyHelper.pid));
    try {
      const raw = (await readMicStatus(udid)).error!;
      const body = await (await requestStatus(`/helper/${udid}/mic/status`)).json();
      expect(body).toEqual({ udid, alive: true, error: expect.any(String) });
      expect(body.error.length).toBeGreaterThan(0);
      expect(body.error).not.toContain("/tmp/");
      // Only the path changes.
      expect(body.error).toBe(raw.replaceAll(dirname(socketPath) + "/", ""));
    } finally {
      rmSync(socketPath, { force: true });
      rmSync(micHelperPidFile(udid), { force: true });
    }
  });

  test("takes host paths out of the body of a 500 reply", async () => {
    const read = spyOn(micHelper, "readMicStatus").mockRejectedValue(
      new Error(`EACCES: permission denied, open '${homedir()}/.serve-sim/simmic/${udid}.pid'`),
    );
    try {
      const response = await requestStatus(`/helper/${udid}/mic/status`);
      expect(response.status).toBe(500);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        udid,
        alive: false,
        error: `EACCES: permission denied, open '${udid}.pid'`,
      });
    } finally {
      read.mockRestore();
    }
  });

  test("takes host process IDs out of the body of a 500 reply", async () => {
    const read = spyOn(micHelper, "readMicStatus").mockRejectedValue(
      new Error("Could not check whether pid 4242 is the mic helper. Check it with `ps -p 4242`."),
    );
    try {
      const response = await requestStatus(`/helper/${udid}/mic/status`);
      expect(response.status).toBe(500);
      expect((await response.json()).error).toBe(
        "Could not check whether pid <pid> is the mic helper. Check it with `ps -p <pid>`.",
      );
    } finally {
      read.mockRestore();
    }
  });

  test("refuses a request without the token when the preview requires one", async () => {
    const gated = { execToken: "mic-status-token", requirePreviewToken: true };
    const path = `/helper/${udid}/mic/status`;
    expect((await requestStatus(path, undefined, gated)).status).toBe(401);
    expect(
      (await requestStatus(path, { headers: { Authorization: "Bearer wrong" } }, gated)).status,
    ).toBe(401);

    const allowed = await requestStatus(
      path,
      { headers: { Authorization: `Bearer ${gated.execToken}` } },
      gated,
    );
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual({ udid, alive: false });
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

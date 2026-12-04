import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "child_process";
import { randomUUID } from "crypto";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "fs";
import { createServer as createNetServer } from "net";
import { dirname } from "path";

import {
  isMicHelperAlive,
  micHelperPidFile,
  micHelperSocketFile,
  readMicStatus,
  sendMicHelperCommand,
  stopMicHelper,
} from "../mic-helper";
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
});

import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { openAimVideo, type AimVideoDependencies } from "../src/aim-video.ts";
import { FramedReader, type ScrcpyControlSession } from "../src/scrcpy.ts";
import {
  prepareDecodableScrcpySession,
  startEmuSession,
  type EmuSession,
  type StartEmuSessionOptions,
} from "../src/stream-session.ts";

const SERIAL = "emulator-5554";
const PANEL = { width: 128, height: 96 };
const PREAMBLE = Buffer.alloc(81);
PREAMBLE.write("Example display", 1);
PREAMBLE.write("h264", 65);
PREAMBLE.writeUInt32BE(0x80000000, 69);
PREAMBLE.writeUInt32BE(PANEL.width, 73);
PREAMBLE.writeUInt32BE(PANEL.height, 77);

function frame(flag: bigint, data: number[]) {
  const header = Buffer.alloc(12);
  header.writeBigUInt64BE(flag);
  header.writeUInt32BE(data.length, 8);
  return Buffer.concat([header, Buffer.from(data)]);
}

const CONFIG = frame(1n << 62n, [0, 0, 0, 1, 0x67, 0x64, 0, 0, 0, 1, 0x68, 0xee]);
const KEY = frame(1n << 61n, [0, 0, 0, 1, 0x65]);

async function aimHarness() {
  const directory = await mkdtemp("/tmp/aim-");
  const path = join(directory, "video.sock");
  const peer = Promise.withResolvers<{ socket: Socket; closed: Promise<unknown> }>();
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    const closed = new Promise((resolve) =>
      socket.once("close", () => resolve(sockets.delete(socket))),
    );
    void new FramedReader(socket).read(20, "header").then(() => {
      peer.resolve({ socket, closed });
    }, peer.reject);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });

  const proc = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
  });
  const socket = Object.assign(new EventEmitter(), {
    writable: true,
    destroyed: false,
  });
  const caller = new AbortController();
  let controlCloses = 0;
  const control: ScrcpyControlSession = {
    transport: "scrcpy-control",
    serial: SERIAL,
    scid: "00000001",
    localPort: 0,
    proc: proc as unknown as ScrcpyControlSession["proc"],
    controlSocket: socket as unknown as Socket,
    async close() {
      controlCloses++;
      socket.emit("close", false);
    },
  };
  const options: StartEmuSessionOptions = {
    mode: "aim",
    aimVideo: { serial: SERIAL, socketPath: path },
    serial: SERIAL,
    grpcImageMode: "png",
    inputSource: "scrcpy",
    signal: caller.signal,
  };
  const aim: AimVideoDependencies = {
    getDeviceSize: async () => PANEL,
    startScrcpyControl: async () => control,
  };
  let startup: Promise<EmuSession> | undefined;
  const track = (pending: Promise<EmuSession>) => {
    startup = pending;
    void pending.catch(() => {});
    return pending;
  };

  return {
    peer: peer.promise,
    proc,
    socket,
    caller,
    get controlCloses() {
      return controlCloses;
    },
    start: () => track(startEmuSession(options, { waitForBoot: async () => {}, aim })),
    waitForKeyframe(onKeyRead?: () => void) {
      const waiting = Promise.withResolvers<void>();
      const ready = track(
        openAimVideo(options, path, aim).then((raw) => {
          const readFrame = raw.readFrame;
          let reads = 0;
          raw.readFrame = async () => {
            if (++reads === 2) waiting.resolve();
            const packet = await readFrame();
            if (onKeyRead && packet?.type === "frame" && packet.isKey) {
              // Queue the failure when the gate reads the keyframe flag. The gate can
              // settle before the event runs, but the session is still private.
              Object.defineProperty(packet, "isKey", {
                get() {
                  queueMicrotask(onKeyRead);
                  return true;
                },
              });
            }
            return packet;
          };
          return prepareDecodableScrcpySession(raw, caller.signal);
        }),
      );
      return { ready, waiting: waiting.promise };
    },
    async [Symbol.asyncDispose]() {
      caller.abort();
      for (const connection of sockets) connection.destroy();
      const session = await startup?.catch(() => undefined);
      await session?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    },
  };
}

// With the compositor stalled, losing control must settle startup without another socket event.
function startupFailure(startup: Promise<EmuSession>) {
  return Promise.race([
    startup.then(
      () => undefined,
      (error: unknown) => error,
    ),
    setImmediate("startup still pending"),
  ]);
}

describe.skipIf(process.platform === "win32")("AIM control lifecycle", () => {
  test("a clean process exit cancels a stalled video handshake", async () => {
    await using harness = await aimHarness();
    const startup = harness.start();
    const peer = await harness.peer;

    harness.proc.emit("exit", 0, null);

    expect(await startupFailure(startup)).toMatchObject({
      message: "scrcpy exited with code 0 signal null",
    });
    await peer.closed;
    expect(harness.controlCloses).toBe(1);
    expect(harness.proc.listenerCount("exit")).toBe(0);
    expect(harness.socket.listenerCount("error")).toBe(0);
    expect(harness.socket.listenerCount("close")).toBe(0);
    expect(harness.socket.listenerCount("end")).toBe(0);
  });

  test("an exit before the first keyframe prevents publication even if video follows", async () => {
    await using harness = await aimHarness();
    const { ready, waiting } = harness.waitForKeyframe();
    const peer = await harness.peer;
    peer.socket.write(Buffer.concat([PREAMBLE, CONFIG]));
    await waiting;

    harness.proc.emit("exit", 9, null);
    peer.socket.write(KEY);

    await expect(ready).rejects.toThrow("scrcpy exited with code 9 signal null");
    await peer.closed;
    expect(harness.controlCloses).toBe(1);
  });

  test("a control error interrupts a pending keyframe and keeps the original cause", async () => {
    await using harness = await aimHarness();
    const { ready, waiting } = harness.waitForKeyframe();
    const peer = await harness.peer;
    peer.socket.write(Buffer.concat([PREAMBLE, CONFIG]));
    await waiting;
    const cause = new Error("example control reset");

    harness.socket.emit("error", cause);
    harness.proc.emit("exit", 9, null);

    expect(await startupFailure(ready)).toMatchObject({
      message: "scrcpy control socket error: example control reset",
      cause,
    });
    await peer.closed;
    expect(harness.controlCloses).toBe(1);
    expect(harness.proc.listenerCount("exit")).toBe(0);
    // The existing input writer also listens for socket errors and closure.
    expect(harness.socket.listenerCount("error")).toBe(1);
    expect(harness.socket.listenerCount("close")).toBe(1);
  });

  test.each(["end", "close"])(
    "a control socket %s interrupts a pending keyframe",
    async (event) => {
      await using harness = await aimHarness();
      const { ready, waiting } = harness.waitForKeyframe();
      const peer = await harness.peer;
      peer.socket.write(Buffer.concat([PREAMBLE, CONFIG]));
      await waiting;

      harness.socket.emit(event);

      expect(await startupFailure(ready)).toMatchObject({
        message: "scrcpy control socket closed",
      });
      await peer.closed;
      expect(harness.controlCloses).toBe(1);
    },
  );

  test("a process that already exited cannot start the compositor handshake", async () => {
    await using harness = await aimHarness();
    harness.proc.exitCode = 0;

    const failure = await Promise.race([startupFailure(harness.start()), harness.peer]);

    expect(failure).toMatchObject({ message: "scrcpy exited with code 0 signal null" });
    expect(harness.controlCloses).toBe(1);
  });

  test("an already destroyed control socket cannot start the compositor handshake", async () => {
    await using harness = await aimHarness();
    harness.socket.destroyed = true;

    const failure = await Promise.race([startupFailure(harness.start()), harness.peer]);

    expect(failure).toMatchObject({ message: "scrcpy control socket closed" });
    expect(harness.controlCloses).toBe(1);
  });

  test("control loss as the readiness gate settles still prevents publication", async () => {
    await using harness = await aimHarness();
    const { ready } = harness.waitForKeyframe(() => harness.proc.emit("exit", 9, null));
    const peer = await harness.peer;
    peer.socket.write(Buffer.concat([PREAMBLE, CONFIG, KEY]));

    await expect(ready).rejects.toThrow("scrcpy exited with code 9 signal null");
    await peer.closed;
  });

  test("the original caller abort still interrupts a pending keyframe", async () => {
    await using harness = await aimHarness();
    const { ready, waiting } = harness.waitForKeyframe();
    const peer = await harness.peer;
    peer.socket.write(Buffer.concat([PREAMBLE, CONFIG]));
    await waiting;
    const reason = new Error("caller stopped startup");

    harness.caller.abort(reason);
    harness.proc.emit("exit", 9, null);

    expect(await startupFailure(ready)).toBe(reason);
    await peer.closed;
    expect(harness.controlCloses).toBe(1);
  });

  test("hands off buffered video and replays the first runtime control failure", async () => {
    await using harness = await aimHarness();
    const startup = harness.start();
    const peer = await harness.peer;
    peer.socket.write(Buffer.concat([PREAMBLE, CONFIG, KEY]));
    const session = await startup;

    expect(await session.readFrame()).toMatchObject({ type: "frame", isConfig: true });
    expect(await session.readFrame()).toMatchObject({ type: "frame", isKey: true });
    const early: unknown[] = [];
    session.onFatal((failure) => early.push(failure));
    harness.proc.emit("exit", 9, null);
    harness.socket.emit("error", new Error("later failure"));
    const late: unknown[] = [];
    session.onFatal((failure) => late.push(failure));

    expect(early).toEqual([
      {
        message: "scrcpy exited with code 9 signal null",
        code: "process-exit",
        meta: { exitCode: 9 },
      },
    ]);
    expect(late).toEqual(early);
    await session.close();
    await session.close();
    await peer.closed;
    expect(harness.controlCloses).toBe(1);
    expect(harness.proc.listenerCount("exit")).toBe(0);
  });

  test("a clean disconnect after startup rejects input without ending video", async () => {
    await using harness = await aimHarness();
    const startup = harness.start();
    const peer = await harness.peer;
    peer.socket.write(Buffer.concat([PREAMBLE, CONFIG, KEY]));
    const session = await startup;
    const failures: unknown[] = [];
    session.onFatal((failure) => failures.push(failure));

    expect(harness.socket.listenerCount("end")).toBe(0);
    harness.proc.emit("exit", 0, null);
    harness.socket.emit("end");
    harness.socket.emit("close", false);
    await expect(
      session.controls.enqueue({ type: "key", keycode: 66 }, PANEL).completion,
    ).rejects.toThrow("scrcpy control socket closed");
    expect(failures).toEqual([]);
    expect(harness.controlCloses).toBe(0);
  });

  test("explicit shutdown closes both sides without a fatal event", async () => {
    await using harness = await aimHarness();
    const startup = harness.start();
    const peer = await harness.peer;
    peer.socket.write(Buffer.concat([PREAMBLE, CONFIG, KEY]));
    const session = await startup;
    const failures: unknown[] = [];
    session.onFatal((failure) => failures.push(failure));

    await session.close();

    await peer.closed;
    expect(failures).toEqual([]);
    expect(harness.controlCloses).toBe(1);
    expect(harness.proc.listenerCount("exit")).toBe(0);
  });
});

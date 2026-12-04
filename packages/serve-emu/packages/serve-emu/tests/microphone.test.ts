import { describe, expect, test } from "bun:test";
import type { Device } from "../src/adb.ts";
import { MicAudioError } from "../src/mic-audio.ts";
import { MicInjector, MicInjectors } from "../src/mic-injector.ts";
import { ControlInputQueue } from "../src/control-input-queue.ts";
import { createRouter, type EmuApp } from "../src/middleware.ts";
import { handleMicrophoneRequest, isMicrophonePath } from "../src/microphone.ts";
import { startServer } from "../src/server.ts";
import { parseMicrophoneStatusResponse } from "../src/shared/api-contracts.ts";
import type { EmuSession } from "../src/stream-session.ts";

const SERIAL = "emulator-5554";
// One second of silence at 44.1 kHz mono 16-bit.
const PCM = Buffer.alloc(88_200);

/** A mono 16-bit PCM WAV file. */
function wav(pcm: Buffer, sampleRate = 44_100): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

const json = async (response: Response | null) =>
  parseMicrophoneStatusResponse(await response!.json()).microphone;

/** Injectors that never see a recording, so they never open a call. */
function quietInjectors(): MicInjectors {
  return new MicInjectors(
    (serial) =>
      new MicInjector(serial, {
        isRecording: async () => false,
        openStream: async () => {
          throw new Error("no call expected");
        },
        wait: (ms, signal) =>
          new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, ms);
            signal.addEventListener("abort", () => {
              clearTimeout(timer);
              reject(signal.reason);
            });
          }),
      }),
  );
}

function request(method: string, path: string, body?: Uint8Array): Request {
  return new Request(`http://host.test${path}`, {
    method,
    body: body === undefined ? undefined : Buffer.from(body),
  });
}

async function call(
  injectors: MicInjectors,
  method: string,
  path: string,
  options: { body?: Uint8Array; serial?: string; decode?: () => Promise<Buffer> } = {},
) {
  const url = new URL(`http://host.test${path}`);
  const response = await handleMicrophoneRequest(request(method, path, options.body), url, {
    serial: options.serial ?? SERIAL,
    injectors,
    decode: options.decode ?? (async () => PCM),
  });
  return response!;
}

describe("handleMicrophoneRequest", () => {
  test("ignores other paths", async () => {
    const url = new URL("http://host.test/api/camera");
    expect(
      await handleMicrophoneRequest(request("GET", "/api/camera"), url, {
        serial: SERIAL,
        injectors: quietInjectors(),
      }),
    ).toBeNull();
  });

  test("reports an idle microphone before any audio plays", async () => {
    const injectors = quietInjectors();
    const response = await call(injectors, "GET", "/api/microphone");
    expect(parseMicrophoneStatusResponse(await response.json()).microphone).toEqual({
      serial: SERIAL,
      supported: true,
      stream: "idle",
      source: { kind: "silence" },
      lastError: null,
    });
    await injectors.disposeAll();
  });

  test("plays uploaded audio with its label and loop flag, then stops it", async () => {
    const injectors = quietInjectors();
    const decoded: number[] = [];
    const played = await call(injectors, "POST", "/api/microphone/audio?loop=true&label=voice", {
      body: new Uint8Array([1, 2, 3]),
      decode: async () => {
        decoded.push(1);
        return PCM;
      },
    });
    expect(played.status).toBe(200);
    expect(decoded).toEqual([1]);
    expect(parseMicrophoneStatusResponse(await played.json()).microphone).toMatchObject({
      stream: "waiting",
      source: { kind: "audio", label: "voice", loop: true, positionMs: 0, durationMs: 1000 },
    });

    const stopped = await call(injectors, "DELETE", "/api/microphone/audio");
    const status = parseMicrophoneStatusResponse(await stopped.json()).microphone;
    // The injector keeps waiting, so the call stays armed for the next recording.
    expect(status).toMatchObject({ stream: "waiting", source: { kind: "silence" } });
    await injectors.disposeAll();
  });

  test("rejects bad input with 400 and a physical device with 409", async () => {
    const injectors = quietInjectors();
    const badLoop = await call(injectors, "POST", "/api/microphone/audio?loop=yes", {
      body: new Uint8Array([1]),
    });
    expect(badLoop.status).toBe(400);
    expect(await badLoop.json()).toEqual({ ok: false, error: "loop must be true or false" });

    const badFile = await call(injectors, "POST", "/api/microphone/audio", {
      body: new Uint8Array([1]),
      decode: async () => {
        throw new MicAudioError("cannot decode the audio file");
      },
    });
    expect(badFile.status).toBe(400);

    const physical = await call(injectors, "POST", "/api/microphone/audio", {
      body: new Uint8Array([1]),
      serial: "R58M123456",
    });
    expect(physical.status).toBe(409);
    expect(injectors.status("R58M123456")).toMatchObject({ supported: false, stream: "idle" });
    await injectors.disposeAll();
  });

  test("allows only the documented methods", async () => {
    const injectors = quietInjectors();
    expect((await call(injectors, "POST", "/api/microphone")).status).toBe(405);
    expect((await call(injectors, "GET", "/api/microphone/audio")).status).toBe(405);
    expect((await call(injectors, "PUT", "/api/microphone/audio")).status).toBe(405);
    expect((await call(injectors, "GET", "/api/microphone/replay")).status).toBe(405);
    expect((await call(injectors, "DELETE", "/api/microphone/replay")).status).toBe(405);
  });

  test("routes every microphone path through the one handler", () => {
    expect(isMicrophonePath("/api/microphone")).toBe(true);
    expect(isMicrophonePath("/api/microphone/audio")).toBe(true);
    expect(isMicrophonePath("/api/microphone/replay")).toBe(true);
    expect(isMicrophonePath("/api/microphone/other")).toBe(false);
  });
});

describe("microphone replay and loop routes", () => {
  test("replay restarts the loaded clip, and PATCH toggles its loop", async () => {
    const injectors = quietInjectors();
    await call(injectors, "POST", "/api/microphone/audio?label=voice", {
      body: new Uint8Array([1]),
    });

    const replayed = await call(injectors, "POST", "/api/microphone/replay?loop=true");
    expect(replayed.status).toBe(200);
    expect((await json(replayed)).source).toEqual({
      kind: "audio",
      label: "voice",
      loop: true,
      positionMs: 0,
      durationMs: 1000,
      finished: false,
    });
    // Without `loop`, a replay keeps the loop flag.
    const again = await call(injectors, "POST", "/api/microphone/replay");
    expect((await json(again)).source).toMatchObject({ loop: true, positionMs: 0 });

    const patched = await call(injectors, "PATCH", "/api/microphone/audio?loop=false");
    expect(patched.status).toBe(200);
    expect((await json(patched)).source).toMatchObject({ kind: "audio", loop: false });
    await injectors.disposeAll();
  });

  test("returns 409 when no clip is loaded", async () => {
    const injectors = quietInjectors();
    for (const [method, path] of [
      ["POST", "/api/microphone/replay"],
      ["PATCH", "/api/microphone/audio?loop=true"],
    ] as const) {
      const response = await call(injectors, method, path);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ ok: false, error: "no audio clip loaded" });
    }
    // An idle serial stays idle: a refused replay creates no injector.
    expect(injectors.status(SERIAL).stream).toBe("idle");

    await call(injectors, "POST", "/api/microphone/audio", { body: new Uint8Array([1]) });
    await call(injectors, "DELETE", "/api/microphone/audio");
    expect((await call(injectors, "POST", "/api/microphone/replay")).status).toBe(409);
    expect((await call(injectors, "PATCH", "/api/microphone/audio?loop=true")).status).toBe(409);

    // Active live stream also returns 409 for replay/loop without disturbing the stream.
    injectors.get(SERIAL).startStream({ sampleRate: 48_000, label: "browser" });
    expect((await call(injectors, "POST", "/api/microphone/replay")).status).toBe(409);
    expect((await call(injectors, "PATCH", "/api/microphone/audio?loop=true")).status).toBe(409);
    expect(injectors.status(SERIAL).source).toMatchObject({
      kind: "stream",
      label: "browser",
      sampleRate: 48_000,
    });

    // beforeMutation errors abort replay and loop changes.
    for (const [method, path] of [
      ["POST", "/api/microphone/replay"],
      ["PATCH", "/api/microphone/audio?loop=true"],
    ] as const) {
      const response = await handleMicrophoneRequest(
        request(method, path),
        new URL(`http://host.test${path}`),
        {
          serial: SERIAL,
          injectors,
          beforeMutation: () => {
            throw new Error("session changed");
          },
        },
      );
      expect(response!.status).toBe(500);
      expect(await response!.json()).toEqual({ ok: false, error: "session changed" });
    }
    await injectors.disposeAll();
  });

  test("rejects a bad loop flag with 400 and a physical device with 409", async () => {
    const injectors = quietInjectors();
    await call(injectors, "POST", "/api/microphone/audio", { body: new Uint8Array([1]) });
    for (const path of [
      "/api/microphone/replay?loop=yes",
      "/api/microphone/audio",
      "/api/microphone/audio?loop=1",
    ]) {
      const response = await call(
        injectors,
        path.endsWith("replay?loop=yes") ? "POST" : "PATCH",
        path,
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ ok: false, error: "loop must be true or false" });
    }
    for (const [method, path] of [
      ["POST", "/api/microphone/replay"],
      ["PATCH", "/api/microphone/audio?loop=true"],
    ] as const) {
      const response = await call(injectors, method, path, { serial: "R58M123456" });
      expect(response.status).toBe(409);
    }
    expect(injectors.status("R58M123456")).toMatchObject({ supported: false, stream: "idle" });
    await injectors.disposeAll();
  });
});

describe("middleware microphone routes", () => {
  test("serve the microphone without starting a stream session", async () => {
    const created: string[] = [];
    const devices: Device[] = [{ serial: SERIAL, state: "device" }];
    const injectors = quietInjectors();
    const router = createRouter(
      {},
      {
        micInjectors: injectors,
        listDevices: async () => devices,
        listAllDevices: async () => devices,
        createApp: async ({ serial }) => {
          created.push(serial);
          return {} as EmuApp;
        },
      },
    );
    const status = await router.handleRequest(new Request("http://router.test/api/microphone"));
    expect(parseMicrophoneStatusResponse(await status!.json()).microphone.serial).toBe(SERIAL);

    // A WAV header with no data chunk is the caller's fault.
    const bad = await router.handleRequest(
      new Request("http://router.test/api/microphone/audio", {
        method: "POST",
        body: new TextEncoder().encode("RIFF\u0004\u0000\u0000\u0000WAVE"),
      }),
    );
    expect(bad!.status).toBe(400);
    expect(created).toEqual([]);
    await router.stopAll();
  });
});

describe("microphone replay and loop parity", () => {
  async function exercise(send: (path: string, init?: RequestInit) => Promise<Response | null>) {
    const noClip = await send("/api/microphone/replay", { method: "POST" });
    expect(noClip!.status).toBe(409);
    const uploaded = await send("/api/microphone/audio?label=tone", {
      method: "POST",
      body: new Uint8Array(wav(Buffer.alloc(8_820))),
    });
    expect(uploaded!.status).toBe(200);
    const looped = await send("/api/microphone/audio?loop=true", { method: "PATCH" });
    expect((await json(looped)).source).toMatchObject({ kind: "audio", label: "tone", loop: true });
    const replayed = await send("/api/microphone/replay?loop=false", { method: "POST" });
    expect((await json(replayed)).source).toEqual({
      kind: "audio",
      label: "tone",
      loop: false,
      positionMs: 0,
      durationMs: 100,
      finished: false,
    });
    const badLoop = await send("/api/microphone/audio", { method: "PATCH" });
    expect(badLoop!.status).toBe(400);
    const cleared = await send("/api/microphone/audio", { method: "DELETE" });
    expect((await json(cleared)).source).toEqual({ kind: "silence" });
  }

  test("the middleware router serves replay and loop without a stream session", async () => {
    const created: string[] = [];
    const devices: Device[] = [{ serial: SERIAL, state: "device" }];
    const router = createRouter(
      {},
      {
        micInjectors: quietInjectors(),
        listDevices: async () => devices,
        listAllDevices: async () => devices,
        createApp: async ({ serial }) => {
          created.push(serial);
          return {} as EmuApp;
        },
      },
    );
    await exercise((path, init) =>
      router.handleRequest(new Request(`http://router.test${path}`, init)),
    );
    expect(created).toEqual([]);
    await router.stopAll();
  });

  test("the standalone server serves replay and loop", async () => {
    let fetchHandler: ((request: Request, server: unknown) => Promise<Response>) | null = null;
    const serve = ((options: { fetch: typeof fetchHandler }) => {
      fetchHandler = options.fetch;
      return { port: 3300, stop() {} };
    }) as unknown as typeof Bun.serve;
    const started = await startServer(
      { serial: SERIAL, port: 3300 },
      { openSession: async () => fakeSession(SERIAL), serve, micInjectors: quietInjectors() },
    );
    try {
      await exercise((path, init) =>
        fetchHandler!(new Request(`http://127.0.0.1:3300${path}`, init), { upgrade: () => false }),
      );
    } finally {
      await started.stop();
    }
  });
});

function fakeSession(serial: string): EmuSession {
  let resolveEnd: (value: null) => void = () => {};
  const end = new Promise<null>((resolve) => {
    resolveEnd = resolve;
  });
  const controls = new ControlInputQueue({ writer: { async write() {} } });
  return {
    mode: "scrcpy",
    inputSource: "scrcpy",
    serial,
    meta: { deviceName: serial, codecId: "h264", width: 720, height: 1280 },
    controls,
    readFrame: () => end,
    onFatal: () => () => {},
    async close() {
      controls.close();
      resolveEnd(null);
    },
  };
}

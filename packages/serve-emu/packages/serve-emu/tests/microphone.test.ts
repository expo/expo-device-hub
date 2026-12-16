import { describe, expect, test } from "bun:test";
import type { Device } from "../src/adb.ts";
import { MicAudioError } from "../src/mic-audio.ts";
import { MIC_BUSY_ERROR, MicInjector, MicInjectors } from "../src/mic-injector.ts";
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
  return new MicInjectors({
    create: (serial) =>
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
    readBootId: () => null,
  });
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

  test("clears source and busy error on DELETE after FAILED_PRECONDITION (grpc-status 9)", async () => {
    const injectors = new MicInjectors({
      create: (serial) =>
        new MicInjector(serial, {
          isRecording: async () => true,
          openAfterRecordingMs: 0,
          primeStream: null,
          openStream: async () => {
            const done = Promise.reject(
              new Error("injectAudio: grpc-status 9 (There can be only one microphone active)"),
            );
            done.catch(() => {});
            return {
              done,
              write: async () => {
                throw new Error("call has ended");
              },
              end: async () => {},
            };
          },
          log: () => {},
        }),
      readBootId: () => null,
    });

    const played = await call(injectors, "POST", "/api/microphone/audio?label=tone", {
      body: new Uint8Array([1, 2, 3]),
      decode: async () => PCM,
    });
    expect(played.status).toBe(200);
    // Let the microtask queue settle the rejected injectAudio stream.
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));

    const busyRes = await call(injectors, "GET", "/api/microphone");
    expect(parseMicrophoneStatusResponse(await busyRes.json()).microphone).toEqual({
      serial: SERIAL,
      supported: true,
      stream: "idle",
      source: { kind: "silence" },
      lastError: MIC_BUSY_ERROR,
    });

    const stopped = await call(injectors, "DELETE", "/api/microphone/audio");
    expect(stopped.status).toBe(200);
    expect(parseMicrophoneStatusResponse(await stopped.json()).microphone).toEqual({
      serial: SERIAL,
      supported: true,
      stream: "idle",
      source: { kind: "silence" },
      lastError: null,
    });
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

  test("discards an older delayed upload superseded by DELETE or a newer POST", async () => {
    const injectors = quietInjectors();
    const deferred = () => {
      let started!: () => void;
      let release!: (pcm: Buffer) => void;
      const onStart = new Promise<void>((resolve) => {
        started = resolve;
      });
      const decode = () => {
        started();
        return new Promise<Buffer>((resolve) => {
          release = resolve;
        });
      };
      return { onStart, decode, release: (pcm: Buffer) => release(pcm) };
    };

    const first = deferred();
    const firstUpload = call(injectors, "POST", "/api/microphone/audio?label=old&loop=true", {
      body: new Uint8Array([1, 2]),
      decode: first.decode,
    });
    await first.onStart;

    const del = await call(injectors, "DELETE", "/api/microphone/audio");
    expect(del.status).toBe(200);
    first.release(Buffer.alloc(16, 1));
    const oldRes = await firstUpload;
    expect(oldRes.status).toBe(409);
    expect(injectors.status(SERIAL).source).toEqual({ kind: "silence" });

    // A slow older POST cannot overwrite a faster newer POST, either.
    const slow = deferred();
    const slowUpload = call(injectors, "POST", "/api/microphone/audio?label=slow", {
      body: new Uint8Array([1, 2]),
      decode: slow.decode,
    });
    await slow.onStart;
    const fastUpload = await call(injectors, "POST", "/api/microphone/audio?label=fast", {
      body: new Uint8Array([3, 4]),
      decode: async () => Buffer.alloc(32, 2),
    });
    expect(fastUpload.status).toBe(200);
    slow.release(Buffer.alloc(16, 1));
    expect((await slowUpload).status).toBe(409);
    expect(injectors.status(SERIAL).source).toMatchObject({ kind: "audio", label: "fast" });

    // A failed newer POST (400) does not cancel an older valid upload.
    const valid = deferred();
    const validUpload = call(injectors, "POST", "/api/microphone/audio?label=valid", {
      body: new Uint8Array([1, 2]),
      decode: valid.decode,
    });
    await valid.onStart;
    const invalidUpload = await call(injectors, "POST", "/api/microphone/audio?label=bad", {
      body: new Uint8Array([1, 2]),
      decode: async () => {
        throw new MicAudioError("corrupt");
      },
    });
    expect(invalidUpload.status).toBe(400);
    valid.release(Buffer.alloc(16, 3));
    expect((await validUpload).status).toBe(200);
    expect(injectors.status(SERIAL).source).toMatchObject({ kind: "audio", label: "valid" });
    await injectors.disposeAll();
  });

  test("clears loaded audio when emulator boot identity changes on the same serial", async () => {
    let bootId: string | null = "pid_100.ini:1000:8554";
    const injectors = new MicInjectors({
      create: (serial) => new MicInjector(serial, { isRecording: async () => false }),
      readBootId: () => bootId,
    });
    const uploaded = await call(injectors, "POST", "/api/microphone/audio?label=clip&loop=true", {
      body: new Uint8Array([1, 2]),
      decode: async () => Buffer.alloc(32, 1),
    });
    expect(uploaded.status).toBe(200);
    expect(injectors.status(SERIAL).source).toMatchObject({ kind: "audio", label: "clip" });

    // New emulator boot takes over the same serial.
    bootId = "pid_200.ini:2000:8554";
    const status = await call(injectors, "GET", "/api/microphone");
    expect(status.status).toBe(200);
    expect(parseMicrophoneStatusResponse(await status.json()).microphone).toMatchObject({
      stream: "idle",
      source: { kind: "silence" },
    });
    await injectors.disposeAll();
  });

  test("rejects uploads that span a disappearing boot (A -> null -> B) while preserving confirmed new boots", async () => {
    let bootId: string | null = "pid_100.ini:1000:8554";
    const packetsByBoot = new Map<string, Buffer[]>();
    const injectors: MicInjectors = new MicInjectors({
      create: (serial) =>
        new MicInjector(serial, {
          openAfterRecordingMs: 0,
          isRecording: async () => true,
          openStream: async () => {
            const ownerBoot = bootId ?? "unknown";
            const packets = packetsByBoot.get(ownerBoot) ?? [];
            packetsByBoot.set(ownerBoot, packets);
            return {
              done: new Promise<void>(() => {}),
              write: async (audio) => {
                packets.push(Buffer.from(audio));
              },
              end: async () => {},
            };
          },
          verifyBoot: () => injectors.verifyBoot(serial),
          log: () => {},
        }),
      readBootId: () => bootId,
    });

    const nonZeroPcm = Buffer.alloc(1_764 * 2);
    for (let offset = 0; offset < nonZeroPcm.length; offset += 2) {
      nonZeroPcm.writeInt16LE(200, offset);
    }

    // Seed an active injector on boot A.
    const onA = await call(injectors, "POST", "/api/microphone/audio?label=bootA", {
      body: new Uint8Array([1, 2]),
      decode: async () => nonZeroPcm,
    });
    expect(onA.status).toBe(200);
    expect(injectors.status(SERIAL).source).toMatchObject({ kind: "audio", label: "bootA" });

    // Case 1: Boot A disappears (readBootId -> null) and boot B appears during a delayed decode.
    bootId = null;
    let notifyDecodeStart!: () => void;
    const decodeStarted = new Promise<void>((resolve) => {
      notifyDecodeStart = resolve;
    });
    let releaseDecode!: (pcm: Buffer) => void;
    const delayedDecode = () => {
      notifyDecodeStart();
      return new Promise<Buffer>((resolve) => {
        releaseDecode = resolve;
      });
    };

    const spanningUpload = call(injectors, "POST", "/api/microphone/audio?label=spanning", {
      body: new Uint8Array([3, 4]),
      decode: delayedDecode,
    });
    // If the upload enters decode while bootId is null, switch to boot B and release decode;
    // if it rejects immediately on boot loss, the upload settles first.
    const outcome = await Promise.race([
      decodeStarted.then(() => "decoding" as const),
      spanningUpload.then(() => "settled" as const),
    ]);
    bootId = "pid_200.ini:2000:8554";
    if (outcome === "decoding") releaseDecode(nonZeroPcm);
    const spanRes = await spanningUpload;
    expect(spanRes.status).toBe(409);
    expect(injectors.status(SERIAL)).toMatchObject({
      stream: "idle",
      source: { kind: "silence" },
    });
    expect(packetsByBoot.get("pid_200.ini:2000:8554") ?? []).toEqual([]);

    // Case 2: No injector exists and initial lookup sees null, then boot B appears during decode.
    bootId = null;
    await call(injectors, "GET", "/api/microphone");
    let notifyNullDecodeStart!: () => void;
    const nullDecodeStarted = new Promise<void>((resolve) => {
      notifyNullDecodeStart = resolve;
    });
    let releaseNullDecode!: (pcm: Buffer) => void;
    const nullToBUpload = call(injectors, "POST", "/api/microphone/audio?label=null-to-b", {
      body: new Uint8Array([5, 6]),
      decode: () => {
        notifyNullDecodeStart();
        return new Promise<Buffer>((resolve) => {
          releaseNullDecode = resolve;
        });
      },
    });
    await nullDecodeStarted;
    bootId = "pid_200.ini:2000:8554";
    releaseNullDecode(nonZeroPcm);
    const nullToBRes = await nullToBUpload;
    expect(nullToBRes.status).toBe(409);
    expect(injectors.status(SERIAL)).toMatchObject({
      stream: "idle",
      source: { kind: "silence" },
    });
    expect(packetsByBoot.get("pid_200.ini:2000:8554") ?? []).toEqual([]);

    // Case 3: A fresh upload starting directly on a confirmed new boot (B -> C) still succeeds.
    const onB = await call(injectors, "POST", "/api/microphone/audio?label=bootB", {
      body: new Uint8Array([7, 8]),
      decode: async () => nonZeroPcm,
    });
    expect(onB.status).toBe(200);
    bootId = "pid_300.ini:3000:8554";
    const onC = await call(injectors, "POST", "/api/microphone/audio?label=bootC", {
      body: new Uint8Array([9, 10]),
      decode: async () => nonZeroPcm,
    });
    expect(onC.status).toBe(200);
    expect(injectors.status(SERIAL).source).toMatchObject({ kind: "audio", label: "bootC" });
    await injectors.disposeAll();
  });

  test("invalidates a finished one-shot clip after a disconnect when boot discovery was unavailable", async () => {
    let bootId: string | null = null;
    const streams: Array<{
      boot: string | null;
      packets: Buffer[];
      fail: (error: Error) => void;
    }> = [];
    const injectors: MicInjectors = new MicInjectors({
      create: (serial) =>
        new MicInjector(serial, {
          openAfterRecordingMs: 0,
          isRecording: async () => true,
          openStream: async () => {
            let rejectDone!: (error: Error) => void;
            const done = new Promise<void>((_resolve, reject) => {
              rejectDone = reject;
            });
            done.catch(() => {});
            const packets: Buffer[] = [];
            const record = { boot: bootId, packets, fail: rejectDone };
            streams.push(record);
            return {
              done,
              write: async (audio) => {
                packets.push(Buffer.from(audio));
              },
              end: async () => {},
            };
          },
          verifyBoot: () => injectors.verifyBoot(serial),
          log: () => {},
        }),
      readBootId: () => bootId,
    });

    // 40 ms of non-zero PCM (2 packets) so the one-shot clip finishes quickly.
    const clipPcm = Buffer.alloc(1_764 * 2);
    for (let offset = 0; offset < clipPcm.length; offset += 2) {
      clipPcm.writeInt16LE(400, offset);
    }

    const uploaded = await call(injectors, "POST", "/api/microphone/audio?label=once&loop=false", {
      body: new Uint8Array([1, 2]),
      decode: async () => clipPcm,
    });
    expect(uploaded.status).toBe(200);

    const deadline = Date.now() + 2_000;
    while (true) {
      const source = injectors.status(SERIAL).source;
      if (source.kind === "audio" && source.finished) break;
      if (Date.now() > deadline) throw new Error("timed out waiting for clip to finish");
      await Bun.sleep(10);
    }
    expect(streams.length).toBe(1);
    expect(streams[0]!.packets.some((p) => p.readInt16LE(0) === 200)).toBe(true);

    // Fail the gRPC call while discovery is still unavailable (bootId === null).
    streams[0]!.fail(new Error("injectAudio: grpc-status 14"));
    const disposeDeadline = Date.now() + 2_000;
    while (injectors.status(SERIAL).stream !== "idle") {
      if (Date.now() > disposeDeadline) break;
      await Bun.sleep(10);
    }

    // A known boot now appears on the same serial; the finished clip must NOT carry over.
    bootId = "pid_200.ini:2000:8554";
    const statusRes = await call(injectors, "GET", "/api/microphone");
    expect(statusRes.status).toBe(200);
    expect(parseMicrophoneStatusResponse(await statusRes.json()).microphone).toMatchObject({
      stream: "idle",
      source: { kind: "silence" },
    });

    const replayRes = await call(injectors, "POST", "/api/microphone/replay");
    expect(replayRes.status).toBe(409);
    expect(await replayRes.json()).toEqual({ ok: false, error: "no audio clip loaded" });
    expect(streams.length).toBe(1);
    await injectors.disposeAll();
  });
});

function pcmWav(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(44_100, 24);
  header.writeUInt32LE(44_100 * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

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

  test("rejects pending uploads held across /api/avds/stop and router.stopAll()", async () => {
    const buildStreamingWav = () => {
      let releaseChunk!: () => void;
      const bodyReady = new Promise<void>((resolve) => {
        releaseChunk = resolve;
      });
      let notifyReading!: () => void;
      const reading = new Promise<void>((resolve) => {
        notifyReading = resolve;
      });
      const wavBytes = pcmWav(Buffer.alloc(16, 1));
      let pulls = 0;
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          pulls++;
          if (pulls === 1) {
            controller.enqueue(wavBytes.subarray(0, 12));
            return;
          }
          notifyReading();
          await bodyReady;
          controller.enqueue(wavBytes.subarray(12));
          controller.close();
        },
      });
      return { stream, reading, releaseChunk };
    };

    // Case 1: /api/avds/stop while POST body is still uploading.
    {
      const devices: Device[] = [{ serial: SERIAL, state: "device" }];
      const injectors = quietInjectors();
      const router = createRouter(
        {},
        {
          micInjectors: injectors,
          listDevices: async () => devices,
          listAllDevices: async () => devices,
          stopEmulator: async () => {
            devices.length = 0;
          },
        },
      );
      const { stream, reading, releaseChunk } = buildStreamingWav();
      const pendingUpload = router.handleRequest(
        new Request(`http://router.test/api/microphone/audio?device=${SERIAL}&label=stale`, {
          method: "POST",
          body: stream,
        }),
      );
      await reading;
      const stopRes = await router.handleRequest(
        new Request("http://router.test/api/avds/stop", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ serial: SERIAL }),
        }),
      );
      expect(stopRes!.status).toBe(200);
      releaseChunk();
      const uploadRes = await pendingUpload;
      expect(uploadRes!.status).toBe(409);
      expect(injectors.status(SERIAL)).toMatchObject({
        stream: "idle",
        source: { kind: "silence" },
      });
      await router.stopAll();
    }

    // Case 2: router.stopAll() while POST body is still uploading.
    {
      const devices: Device[] = [{ serial: SERIAL, state: "device" }];
      const injectors = quietInjectors();
      const router = createRouter(
        {},
        {
          micInjectors: injectors,
          listDevices: async () => devices,
          listAllDevices: async () => devices,
        },
      );
      const { stream, reading, releaseChunk } = buildStreamingWav();
      const pendingUpload = router.handleRequest(
        new Request(`http://router.test/api/microphone/audio?device=${SERIAL}&label=stale`, {
          method: "POST",
          body: stream,
        }),
      );
      await reading;
      await router.stopAll();
      releaseChunk();
      const uploadRes = await pendingUpload;
      expect(uploadRes!.status).toBe(409);
      expect(injectors.status(SERIAL)).toMatchObject({
        stream: "idle",
        source: { kind: "silence" },
      });
    }
  });

  test("disposes loaded microphone state when a device disconnects and reconnects on the same serial", async () => {
    let devices: Device[] = [{ serial: SERIAL, state: "device" }];
    const injectors = quietInjectors();
    const router = createRouter(
      {},
      {
        micInjectors: injectors,
        listDevices: async () => devices,
        listAllDevices: async () => devices,
      },
    );
    const uploaded = await router.handleRequest(
      new Request("http://router.test/api/microphone/audio?label=tone&loop=true", {
        method: "POST",
        body: new Uint8Array(pcmWav(Buffer.alloc(16, 1))),
      }),
    );
    expect(uploaded!.status).toBe(200);
    expect(injectors.status(SERIAL).source).toMatchObject({ kind: "audio", label: "tone" });

    // Emulator disappears, router observes it offline, then a new boot returns on the same serial.
    devices = [];
    const offline = await router.handleRequest(new Request("http://router.test/api/devices"));
    expect(offline!.status).toBe(200);
    devices = [{ serial: SERIAL, state: "device" }];
    const after = await router.handleRequest(new Request("http://router.test/api/microphone"));
    expect(after!.status).toBe(200);
    expect(parseMicrophoneStatusResponse(await after!.json()).microphone).toMatchObject({
      stream: "idle",
      source: { kind: "silence" },
    });
    const replayAfter = await router.handleRequest(
      new Request("http://router.test/api/microphone/replay", { method: "POST" }),
    );
    expect(replayAfter!.status).toBe(409);
    await router.stopAll();
  });

  test("rejects replay and reports no loaded clip after a boot identity change on a retained one-shot clip", async () => {
    let bootId: string | null = "pid_111.ini:1000:8554";
    const devices: Device[] = [{ serial: SERIAL, state: "device" }];
    const injectors = new MicInjectors({
      create: (serial) => new MicInjector(serial, { isRecording: async () => false }),
      readBootId: () => bootId,
    });
    const router = createRouter(
      {},
      {
        micInjectors: injectors,
        listDevices: async () => devices,
        listAllDevices: async () => devices,
      },
    );
    const uploaded = await router.handleRequest(
      new Request("http://router.test/api/microphone/audio?label=once&loop=false", {
        method: "POST",
        body: new Uint8Array(pcmWav(Buffer.alloc(16, 1))),
      }),
    );
    expect(uploaded!.status).toBe(200);
    expect(injectors.status(SERIAL).source).toMatchObject({ kind: "audio", label: "once" });

    bootId = "pid_222.ini:2000:8554";
    const replay = await router.handleRequest(
      new Request("http://router.test/api/microphone/replay", { method: "POST" }),
    );
    expect(replay!.status).toBe(409);
    expect(await replay!.json()).toMatchObject({ ok: false, error: "no audio clip loaded" });
    const status = await router.handleRequest(new Request("http://router.test/api/microphone"));
    expect(parseMicrophoneStatusResponse(await status!.json()).microphone).toMatchObject({
      stream: "idle",
      source: { kind: "silence" },
    });

    // Also verify PATCH, POST upload, and offline DELETE succeed/report accurately right after a boot change.
    const uploaded2 = await router.handleRequest(
      new Request("http://router.test/api/microphone/audio?label=boot2&loop=false", {
        method: "POST",
        body: new Uint8Array(pcmWav(Buffer.alloc(16, 1))),
      }),
    );
    expect(uploaded2!.status).toBe(200);
    bootId = "pid_333.ini:3000:8554";
    const patchAfterBoot = await router.handleRequest(
      new Request("http://router.test/api/microphone/audio?loop=true", { method: "PATCH" }),
    );
    expect(patchAfterBoot!.status).toBe(409);
    expect(await patchAfterBoot!.json()).toMatchObject({
      ok: false,
      error: "no audio clip loaded",
    });

    // First POST upload directly after a boot change (without an intervening GET) must not self-invalidate.
    bootId = "pid_444.ini:4000:8554";
    const uploadedAfterPendingBootChange = await router.handleRequest(
      new Request("http://router.test/api/microphone/audio?label=boot4&loop=false", {
        method: "POST",
        body: new Uint8Array(pcmWav(Buffer.alloc(16, 1))),
      }),
    );
    expect(uploadedAfterPendingBootChange!.status).toBe(200);
    expect(injectors.status(SERIAL).source).toMatchObject({ kind: "audio", label: "boot4" });

    // DELETE directly after emulator exit (bootId -> null) must return 200 idle silence, not 409 superseded.
    bootId = null;
    const deletedAfterExit = await router.handleRequest(
      new Request("http://router.test/api/microphone/audio", { method: "DELETE" }),
    );
    expect(deletedAfterExit!.status).toBe(200);
    expect(parseMicrophoneStatusResponse(await deletedAfterExit!.json()).microphone).toMatchObject({
      stream: "idle",
      source: { kind: "silence" },
    });
    await router.stopAll();
  });

  test("keeps a paused microphone stream open across an ADB offline-to-online glitch on the same boot", async () => {
    const waitForStreamState = async (expected: string, injectors: MicInjectors) => {
      const deadline = Date.now() + 2_000;
      while (injectors.status(SERIAL).stream !== expected) {
        if (Date.now() > deadline) {
          throw new Error(`timed out waiting for stream=${expected}`);
        }
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    let devices: Device[] = [{ serial: SERIAL, state: "device" }];
    let bootId: string | null = "pid_500.ini:1000:8554";
    let recording = true;
    let streamEnded = false;
    const injectors = new MicInjectors({
      create: (serial) =>
        new MicInjector(serial, {
          openAfterRecordingMs: 0,
          isRecording: async () => recording,
          openStream: async () => ({
            done: new Promise<void>(() => {}),
            write: async () => {},
            end: async () => {
              streamEnded = true;
            },
          }),
          log: () => {},
        }),
      readBootId: () => bootId,
    });
    const router = createRouter(
      {},
      {
        micInjectors: injectors,
        listDevices: async () => devices.filter((d) => d.state === "device"),
        listAllDevices: async () => devices,
      },
    );

    const uploaded = await router.handleRequest(
      new Request("http://router.test/api/microphone/audio?label=tone&loop=true", {
        method: "POST",
        body: new Uint8Array(pcmWav(Buffer.alloc(16, 1))),
      }),
    );
    expect(uploaded!.status).toBe(200);
    // Let the stream open, then pause between recordings (LLP 0026 Android rule 3).
    await waitForStreamState("streaming", injectors);
    recording = false;
    await waitForStreamState("paused", injectors);

    // ADB temporarily reports the live emulator offline, but the host emulator process is unchanged.
    devices = [{ serial: SERIAL, state: "offline" }];
    const offlineList = await router.handleRequest(new Request("http://router.test/api/devices"));
    expect(offlineList!.status).toBe(200);
    expect(streamEnded).toBe(false);
    expect(injectors.status(SERIAL)).toMatchObject({
      stream: "paused",
      source: { kind: "audio", label: "tone" },
    });

    // ADB reconnects: the paused stream and clip are still intact.
    devices = [{ serial: SERIAL, state: "device" }];
    const onlineStatus = await router.handleRequest(
      new Request("http://router.test/api/microphone"),
    );
    expect(parseMicrophoneStatusResponse(await onlineStatus!.json()).microphone).toMatchObject({
      stream: "paused",
      source: { kind: "audio", label: "tone" },
    });
    expect(streamEnded).toBe(false);

    // Once the emulator process actually exits (boot identity disappears), disposal happens.
    devices = [];
    bootId = null;
    await router.handleRequest(new Request("http://router.test/api/devices"));
    expect(streamEnded).toBe(true);
    expect(injectors.status(SERIAL)).toMatchObject({
      stream: "idle",
      source: { kind: "silence" },
    });
    await router.stopAll();
  });

  test("does not prime the microphone when starting a video session", async () => {
    let primeCalls = 0;
    const devices: Device[] = [{ serial: SERIAL, state: "device" }];
    const injectors = new MicInjectors({
      create: (serial) =>
        new MicInjector(serial, {
          isRecording: async () => false,
          primeStream: async () => {
            primeCalls++;
          },
          openStream: async () => {
            throw new Error("no call expected");
          },
          log: () => {},
        }),
      readBootId: () => null,
    });
    const fakeApp = {
      serial: SERIAL,
      isStreaming: () => true,
      handleRequest: async () => Response.json({ ok: true }),
      stop: async () => {},
    } as unknown as EmuApp;
    const router = createRouter(
      {},
      {
        micInjectors: injectors,
        listDevices: async () => devices,
        listAllDevices: async () => devices,
        createApp: async () => fakeApp,
      },
    );

    const res = await router.handleRequest(
      new Request(`http://router.test/health?device=${SERIAL}`),
    );
    expect(res!.status).toBe(200);
    expect(primeCalls).toBe(0);
    expect(injectors.status(SERIAL)).toMatchObject({ stream: "idle", source: { kind: "silence" } });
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

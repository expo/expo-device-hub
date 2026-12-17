import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { Device } from "../src/adb.ts";
import { ControlInputQueue } from "../src/control-input-queue.ts";
import type { AudioInjectionStream } from "../src/emulator-grpc.ts";
import { MIC_BUSY_ERROR, MicInjector, MicInjectors } from "../src/mic-injector.ts";
import {
  decodeMicPcmFrame,
  encodeMicPcmFrame,
  fromBunMicSocket,
  MAX_MIC_WS_FRAME_BYTES,
  MAX_MIC_WS_TEXT_BYTES,
  MicPcmFrameError,
  type MicSocket,
} from "../src/mic-ws.ts";
import { createRouter, type EmuApp, fromWsMicSocket } from "../src/middleware.ts";
import { startServer } from "../src/server.ts";
import { parseWsMicServerMessage } from "../src/shared/websocket-contracts.ts";
import type { EmuSession } from "../src/stream-session.ts";
import { readNoOrientation } from "./fixtures/orientation.ts";

const SERIAL = "emulator-5554";
const PHYSICAL = "R58M123456";
const TOKEN = "mic-ws-token";

/** `ms` of a constant 16-bit sample value at `sampleRate`. */
function constantPcm(ms: number, value: number, sampleRate = 44_100): Buffer {
  const pcm = Buffer.alloc(Math.round((sampleRate * ms) / 1_000) * 2);
  for (let offset = 0; offset < pcm.length; offset += 2) pcm.writeInt16LE(value, offset);
  return pcm;
}

/** A WAV file of 100 ms of silence, for the HTTP upload route. */
function wav(): Uint8Array<ArrayBuffer> {
  const pcm = Buffer.alloc(8_820);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(44_100, 24);
  header.writeUInt32LE(88_200, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return new Uint8Array(Buffer.concat([header, pcm]));
}

async function waitFor(condition: () => boolean, label: string, timeoutMs = 2_000) {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await Bun.sleep(5);
  }
}

/**
 * Injectors whose app always records, and whose `injectAudio` calls are recorded, so a test sees
 * the packets that reach the emulator.
 */
function recordingInjectors(options?: { readBootId?: (serial: string) => string | null }) {
  const packets: Buffer[] = [];
  let opened = 0;
  let ended = 0;
  const injectors = new MicInjectors({
    create: (serial) =>
      new MicInjector(serial, {
        isRecording: async () => true,
        openStream: async (): Promise<AudioInjectionStream> => {
          opened++;
          return {
            done: new Promise<void>(() => {}),
            write: async (audio) => {
              packets.push(Buffer.from(audio));
            },
            end: async () => {
              ended++;
            },
          };
        },
        log: () => {},
      }),
    readBootId: options?.readBootId ?? (() => null),
  });
  return {
    injectors,
    packets,
    opened: () => opened,
    ended: () => ended,
    /** True once a packet holds `value` in every sample. */
    heard: (value: number) =>
      packets.some((packet) => {
        for (let offset = 0; offset < packet.length; offset += 2) {
          if (packet.readInt16LE(offset) !== value) return false;
        }
        return true;
      }),
  };
}

type FakeMicSocket = {
  socket: MicSocket;
  sent: Array<Record<string, unknown>>;
  closed: { code?: number; reason?: string } | null;
  binary(data: Uint8Array): void;
  text(data: string): void;
  disconnect(): void;
};

/** A transport-free `MicSocket`. `close` fires the close handlers, as a transport does. */
function fakeMicSocket(): FakeMicSocket {
  const handlers = {
    binary: null as ((data: Uint8Array) => void) | null,
    text: null as ((data: string) => void) | null,
    close: [] as Array<() => void>,
  };
  const fake: FakeMicSocket = {
    sent: [],
    closed: null,
    socket: {
      send(text) {
        if (fake.closed) return;
        fake.sent.push(JSON.parse(text) as Record<string, unknown>);
      },
      close(code, reason) {
        if (fake.closed) return;
        fake.closed = { code, reason };
        for (const handler of handlers.close) handler();
      },
      onBinaryMessage(handler) {
        handlers.binary = handler;
      },
      onTextMessage(handler) {
        handlers.text = handler;
      },
      onClose(handler) {
        handlers.close.push(handler);
      },
    },
    binary: (data) => handlers.binary?.(data),
    text: (data) => handlers.text?.(data),
    disconnect() {
      if (fake.closed) return;
      fake.closed = { code: 1006 };
      for (const handler of handlers.close) handler();
    },
  };
  return fake;
}

function routerFor(
  devices: Device[],
  options: {
    sessionToken?: string;
    injectors?: MicInjectors;
    allowedOrigins?: string[];
    serial?: string;
  } = {},
) {
  const created: string[] = [];
  const stopped: string[] = [];
  const recorder = recordingInjectors();
  const injectors = options.injectors ?? recorder.injectors;
  const router = createRouter(
    {
      ...(options.sessionToken ? { sessionToken: options.sessionToken } : {}),
      ...(options.allowedOrigins ? { allowedOrigins: options.allowedOrigins } : {}),
      ...(options.serial ? { serial: options.serial } : {}),
    },
    {
      micInjectors: injectors,
      listDevices: async () => devices,
      listAllDevices: async () => devices,
      listRunningAvds: async () => [],
      stopEmulator: async (serial) => {
        stopped.push(serial);
      },
      createApp: async ({ serial }) => {
        created.push(serial);
        return {} as EmuApp;
      },
    },
  );
  return { router, created, stopped, injectors, recorder };
}

const singleEmulator: Device[] = [{ serial: SERIAL, state: "device" }];
const devices: Device[] = [
  { serial: SERIAL, state: "device" },
  { serial: PHYSICAL, state: "device" },
];

function upgrade(path = "/ws/microphone", headers: Record<string, string> = {}): Request {
  return new Request(`http://router.test${path}`, { headers });
}

describe("microphone PCM frames", () => {
  test("encode and decode share one layout: a uint32 LE rate, then mono 16-bit LE PCM", () => {
    const pcm = new Uint8Array([1, 2, 3, 4]);
    const frame = encodeMicPcmFrame(pcm, 48_000);
    expect(Array.from(frame)).toEqual([0x80, 0xbb, 0x00, 0x00, 1, 2, 3, 4]);
    const decoded = decodeMicPcmFrame(frame);
    expect(decoded.sampleRate).toBe(48_000);
    expect(Array.from(decoded.pcm)).toEqual([1, 2, 3, 4]);
  });

  test("keeps a trailing odd byte, which the jitter buffer drops", () => {
    const decoded = decodeMicPcmFrame(encodeMicPcmFrame(new Uint8Array([9, 8, 7]), 44_100));
    expect(decoded).toMatchObject({ sampleRate: 44_100 });
    expect(Array.from(decoded.pcm)).toEqual([9, 8, 7]);
    // A header alone is a frame with no samples.
    expect(decodeMicPcmFrame(encodeMicPcmFrame(new Uint8Array(), 8_000)).pcm.length).toBe(0);
  });

  test("decodes a frame that is a view into a larger buffer", () => {
    const backing = new Uint8Array(16);
    backing.set(encodeMicPcmFrame(new Uint8Array([5, 6]), 16_000), 3);
    const decoded = decodeMicPcmFrame(backing.subarray(3, 9));
    expect(decoded.sampleRate).toBe(16_000);
    expect(Array.from(decoded.pcm)).toEqual([5, 6]);
  });

  test("rejects a frame shorter than its header and an unsupported rate", () => {
    expect(() => decodeMicPcmFrame(new Uint8Array(3))).toThrow(MicPcmFrameError);
    expect(() => decodeMicPcmFrame(new Uint8Array(3))).toThrow("at least 4 bytes");
    for (const rate of [0, 7_999, 192_001, 0xffffffff]) {
      const frame = new Uint8Array(6);
      new DataView(frame.buffer).setUint32(0, rate, true);
      expect(() => decodeMicPcmFrame(frame)).toThrow(MicPcmFrameError);
    }
    expect(() => encodeMicPcmFrame(new Uint8Array(2), 1_000)).toThrow(RangeError);
    expect(() => encodeMicPcmFrame(new Uint8Array(2), 44_100.5)).toThrow(RangeError);
  });
});

describe("router.attachMicrophoneWebSocket", () => {
  test("streams binary PCM into the emulator without starting a video session", async () => {
    const { router, created, recorder } = routerFor(singleEmulator);
    const client = fakeMicSocket();
    await router.attachMicrophoneWebSocket(client.socket, { request: upgrade() });

    const status = parseWsMicServerMessage(client.sent[0]);
    expect(status).toMatchObject({
      type: "mic-status",
      microphone: {
        serial: SERIAL,
        source: { kind: "stream", label: "browser", sampleRate: 44_100 },
      },
    });
    const injector = recorder.injectors.get(SERIAL);
    await waitFor(() => injector.status().stream === "streaming", "the call to open");

    // 44.1 kHz passes through, halved for QEMU (LLP 0026, Android).
    client.binary(encodeMicPcmFrame(constantPcm(40, 1_000), 44_100));
    await waitFor(() => recorder.heard(500), "44.1 kHz audio on the call");
    // 48 kHz is resampled. A constant signal stays constant.
    recorder.packets.length = 0;
    client.binary(encodeMicPcmFrame(constantPcm(60, 2_000, 48_000), 48_000));
    await waitFor(() => recorder.heard(1_000), "48 kHz audio on the call");
    expect(injector.status().source).toMatchObject({ kind: "stream", sampleRate: 48_000 });

    expect(client.closed).toBeNull();
    expect(created).toEqual([]);
    await router.stopAll();
  });

  test("reads the sample rate, label, and device from the upgrade request", async () => {
    const { router, created } = routerFor([
      { serial: "emulator-5556", state: "device" },
      ...devices,
    ]);
    const client = fakeMicSocket();
    await router.attachMicrophoneWebSocket(client.socket, {
      request: upgrade(`/ws/microphone?device=${SERIAL}&sampleRate=48000&label=tab`),
    });
    expect(client.sent[0]).toMatchObject({
      type: "mic-status",
      microphone: { serial: SERIAL, source: { kind: "stream", label: "tab", sampleRate: 48_000 } },
    });

    // An explicit serial wins over the request.
    const explicit = fakeMicSocket();
    await router.attachMicrophoneWebSocket(explicit.socket, {
      serial: "emulator-5556",
      request: upgrade(`/ws/microphone?device=${SERIAL}`),
      sampleRate: 16_000,
      label: "agent",
    });
    expect(explicit.sent[0]).toMatchObject({
      microphone: {
        serial: "emulator-5556",
        source: { kind: "stream", label: "agent", sampleRate: 16_000 },
      },
    });
    expect(created).toEqual([]);
    await router.stopAll();
  });

  test("refuses bad options, a physical device, and an unknown device", async () => {
    const { router, injectors } = routerFor(devices);
    for (const path of [
      "/ws/microphone?sampleRate=1000",
      "/ws/microphone?sampleRate=abc",
      `/ws/microphone?label=${"x".repeat(201)}`,
      `/ws/microphone?device=${PHYSICAL}`,
      "/ws/microphone?device=emulator-9999",
    ]) {
      const client = fakeMicSocket();
      await router.attachMicrophoneWebSocket(client.socket, { request: upgrade(path) });
      expect([path, client.sent[0]?.type]).toEqual([path, "error"]);
      expect(typeof client.sent[0]?.error).toBe("string");
      expect([path, client.closed?.code]).toEqual([path, 1008]);
      // A close reason must fit in a control frame.
      expect(Buffer.byteLength(client.closed?.reason ?? "")).toBeLessThanOrEqual(123);
    }
    // A physical device never gets an injector.
    expect(injectors.status(PHYSICAL)).toMatchObject({ supported: false, stream: "idle" });
    await router.stopAll();
  });

  test("requires the session token as a bearer or a subprotocol", async () => {
    const { router, injectors } = routerFor(singleEmulator, { sessionToken: TOKEN });
    const subprotocol = upgrade("/ws/microphone", {
      "sec-websocket-protocol": `serve-emu.token.${TOKEN}`,
    });
    expect(router.authorizeUpgrade(subprotocol)).toBe(true);

    for (const request of [
      undefined,
      upgrade(),
      upgrade("/ws/microphone", { "sec-websocket-protocol": "serve-emu.token.wrong" }),
      // An upgrade never takes the token from the query.
      upgrade(`/ws/microphone?token=${TOKEN}`),
    ]) {
      if (request) expect(router.authorizeUpgrade(request)).toBe(false);
      const client = fakeMicSocket();
      await router.attachMicrophoneWebSocket(client.socket, { request });
      expect(client.closed).toEqual({ code: 1008, reason: "Unauthorized" });
      expect(client.sent).toEqual([]);
    }
    expect(injectors.status(SERIAL).stream).toBe("idle");

    for (const request of [
      subprotocol,
      upgrade("/ws/microphone", { authorization: `Bearer ${TOKEN}` }),
    ]) {
      const client = fakeMicSocket();
      await router.attachMicrophoneWebSocket(client.socket, { request });
      expect(client.sent[0]?.type).toBe("mic-status");
    }
    await router.stopAll();
  });

  test("a newer socket, an upload, and a stop displace the socket at once", async () => {
    const { router } = routerFor(singleEmulator);
    const first = fakeMicSocket();
    await router.attachMicrophoneWebSocket(first.socket, { request: upgrade() });
    const second = fakeMicSocket();
    await router.attachMicrophoneWebSocket(second.socket, { request: upgrade() });
    expect(first.sent.at(-1)).toEqual({ type: "mic-stopped", reason: "replaced" });
    expect(first.closed).toEqual({ code: 1000, reason: "replaced" });
    expect(second.closed).toBeNull();

    const upload = await router.handleRequest(
      new Request("http://router.test/api/microphone/audio?label=clip", {
        method: "POST",
        body: wav(),
      }),
    );
    expect(upload.status).toBe(200);
    expect(second.sent.at(-1)).toEqual({ type: "mic-stopped", reason: "replaced" });
    expect(second.closed).toEqual({ code: 1000, reason: "replaced" });

    const third = fakeMicSocket();
    await router.attachMicrophoneWebSocket(third.socket, { request: upgrade() });
    const cleared = await router.handleRequest(
      new Request("http://router.test/api/microphone/audio", { method: "DELETE" }),
    );
    expect(cleared.status).toBe(200);
    expect(third.sent.at(-1)).toEqual({ type: "mic-stopped", reason: "stopped" });
    expect(third.closed).toEqual({ code: 1000, reason: "stopped" });
    // A displaced socket's own close does not end the newer source.
    expect(
      ((await cleared.json()) as { microphone: { source: unknown } }).microphone.source,
    ).toEqual({ kind: "silence" });
    await router.stopAll();
  });

  test("an emulator stop, disposeMicrophone, and a router stop close the socket as a shutdown", async () => {
    const { router, stopped } = routerFor(singleEmulator);
    const client = fakeMicSocket();
    await router.attachMicrophoneWebSocket(client.socket, { request: upgrade() });
    const response = await router.handleRequest(
      new Request("http://router.test/api/avds/stop", {
        method: "POST",
        body: JSON.stringify({ serial: SERIAL }),
      }),
    );
    expect(response.status).toBe(200);
    expect(stopped).toEqual([SERIAL]);
    expect(client.sent.at(-1)).toEqual({ type: "mic-stopped", reason: "shutdown" });
    expect(client.closed).toEqual({ code: 1001, reason: "shutdown" });

    // Per-serial disposal (used by Hub shutdown/remove) also ends a live socket cleanly.
    const disposed = routerFor(singleEmulator);
    const liveDisposed = fakeMicSocket();
    await disposed.router.attachMicrophoneWebSocket(liveDisposed.socket, { request: upgrade() });
    await disposed.router.disposeMicrophone(SERIAL);
    expect(liveDisposed.sent.at(-1)).toEqual({ type: "mic-stopped", reason: "shutdown" });
    expect(liveDisposed.closed).toEqual({ code: 1001, reason: "shutdown" });
    expect(disposed.injectors.status(SERIAL)).toMatchObject({
      stream: "idle",
      source: { kind: "silence" },
    });
    await disposed.router.stopAll();

    const other = routerFor(singleEmulator);
    const live = fakeMicSocket();
    await other.router.attachMicrophoneWebSocket(live.socket, { request: upgrade() });
    const stopping = other.router.stopAll();
    expect(live.sent.at(-1)).toEqual({ type: "mic-stopped", reason: "shutdown" });
    expect(live.closed).toEqual({ code: 1001, reason: "shutdown" });
    await stopping;

    // A stopped router refuses a new socket.
    const late = fakeMicSocket();
    await other.router.attachMicrophoneWebSocket(late.socket, { request: upgrade() });
    expect(late.closed?.code).toBe(1001);
    await router.stopAll();
  });

  test("a client stop and a disconnect send silence and keep the call open", async () => {
    const { router, recorder } = routerFor(singleEmulator);
    const injector = recorder.injectors.get(SERIAL);

    const client = fakeMicSocket();
    await router.attachMicrophoneWebSocket(client.socket, { request: upgrade() });
    await waitFor(() => injector.status().stream === "streaming", "the call to open");
    client.text(JSON.stringify({ type: "stop" }));
    expect(client.sent.at(-1)).toMatchObject({
      type: "mic-status",
      microphone: { stream: "streaming", source: { kind: "silence" } },
    });
    expect(client.closed).toEqual({ code: 1000, reason: "stopped" });

    const next = fakeMicSocket();
    await router.attachMicrophoneWebSocket(next.socket, { request: upgrade() });
    expect(injector.status().source.kind).toBe("stream");
    next.disconnect();
    expect(injector.status().source).toEqual({ kind: "silence" });
    // Nothing more goes to a socket that closed.
    expect(next.sent.map((message) => message.type)).toEqual(["mic-status"]);

    // LLP 0026 (Android rule 3): one call, still open.
    await Bun.sleep(50);
    expect(injector.status().stream).toBe("streaming");
    expect(recorder.opened()).toBe(1);
    expect(recorder.ended()).toBe(0);
    await router.stopAll();
  });

  test("an oversized frame closes the socket with 1009 and ends its stream", async () => {
    const { router, recorder } = routerFor(singleEmulator);
    const injector = recorder.injectors.get(SERIAL);
    const binary = fakeMicSocket();
    await router.attachMicrophoneWebSocket(binary.socket, { request: upgrade() });
    // The largest frame is fine.
    binary.binary(encodeMicPcmFrame(new Uint8Array(MAX_MIC_WS_FRAME_BYTES - 4), 44_100));
    expect(binary.closed).toBeNull();
    binary.binary(new Uint8Array(MAX_MIC_WS_FRAME_BYTES + 1));
    expect(binary.closed).toEqual({ code: 1009, reason: "message too large" });
    expect(injector.status().source).toEqual({ kind: "silence" });

    const text = fakeMicSocket();
    await router.attachMicrophoneWebSocket(text.socket, { request: upgrade() });
    text.text(" ".repeat(MAX_MIC_WS_TEXT_BYTES + 1));
    expect(text.closed).toEqual({ code: 1009, reason: "message too large" });
    expect(injector.status().source).toEqual({ kind: "silence" });

    // Multi-byte UTF-8 text within code-unit limit but over byte limit still closes with 1009.
    const utf8 = fakeMicSocket();
    await router.attachMicrophoneWebSocket(utf8.socket, { request: upgrade() });
    utf8.text("€".repeat(Math.floor(MAX_MIC_WS_TEXT_BYTES / 2)));
    expect(utf8.closed).toEqual({ code: 1009, reason: "message too large" });
    expect(injector.status().source).toEqual({ kind: "silence" });
    await router.stopAll();
  });

  test("handles disconnect, stopAll, and early stop messages while serial resolution is pending", async () => {
    let resolveDevices!: (list: Device[]) => void;
    const injectors = new MicInjectors({ readBootId: () => null });
    const router = createRouter(
      {},
      {
        micInjectors: injectors,
        listDevices: () =>
          new Promise<Device[]>((resolve) => {
            resolveDevices = resolve;
          }),
        listAllDevices: async () => devices,
        createApp: async () => ({}) as EmuApp,
      },
    );

    // 1. Disconnecting before resolveSerial finishes creates no injector/stream.
    const dropped = fakeMicSocket();
    const pendingDropped = router.attachMicrophoneWebSocket(dropped.socket, { request: upgrade() });
    dropped.disconnect();
    resolveDevices(singleEmulator);
    await pendingDropped;
    expect(injectors.status(SERIAL).stream).toBe("idle");

    // 2. Early {"type":"stop"} sent while serial resolution is pending is replayed and closes 1000,
    //    even after a full binary queue or when followed by more PCM frames.
    for (const order of ["pcm-then-stop", "stop-then-pcm"] as const) {
      let resolveForEarly!: (list: Device[]) => void;
      const router2 = createRouter(
        {},
        {
          micInjectors: new MicInjectors({ readBootId: () => null }),
          listDevices: () =>
            new Promise<Device[]>((resolve) => {
              resolveForEarly = resolve;
            }),
          listAllDevices: async () => singleEmulator,
          createApp: async () => ({}) as EmuApp,
        },
      );
      const earlyStop = fakeMicSocket();
      const pendingEarly = router2.attachMicrophoneWebSocket(earlyStop.socket, {
        request: upgrade(),
      });
      const pcm = encodeMicPcmFrame(constantPcm(20, 400), 44_100);
      if (order === "pcm-then-stop") {
        for (let i = 0; i < 20; i++) earlyStop.binary(pcm);
        earlyStop.text(JSON.stringify({ type: "stop" }));
      } else {
        earlyStop.text(JSON.stringify({ type: "stop" }));
        for (let i = 0; i < 20; i++) earlyStop.binary(pcm);
      }
      resolveForEarly(singleEmulator);
      await pendingEarly;
      expect(earlyStop.closed).toEqual({ code: 1000, reason: "stopped" });
      await router2.stopAll();
    }

    // 2b. Early {"type":"stop"} during device lookup must NOT replace an already loaded clip.
    {
      let resolveForClip!: (list: Device[]) => void;
      let calls = 0;
      const clipInjectors = new MicInjectors({
        create: (serial) => new MicInjector(serial, { isRecording: async () => false }),
        readBootId: () => null,
      });
      const routerClip = createRouter(
        {},
        {
          micInjectors: clipInjectors,
          listDevices: () => {
            calls++;
            if (calls === 1) return Promise.resolve(singleEmulator);
            return new Promise<Device[]>((resolve) => {
              resolveForClip = resolve;
            });
          },
          listAllDevices: async () => singleEmulator,
          createApp: async () => ({}) as EmuApp,
        },
      );
      const loaded = await routerClip.handleRequest(
        new Request("http://router.test/api/microphone/audio?label=keep&loop=false", {
          method: "POST",
          body: new Uint8Array(wav()),
        }),
      );
      expect(loaded!.status).toBe(200);
      const cancelling = fakeMicSocket();
      const pending = routerClip.attachMicrophoneWebSocket(cancelling.socket, {
        request: upgrade(),
      });
      cancelling.text(JSON.stringify({ type: "stop" }));
      resolveForClip(singleEmulator);
      await pending;
      expect(cancelling.closed).toEqual({ code: 1000, reason: "stopped" });
      expect(clipInjectors.status(SERIAL).source).toMatchObject({ kind: "audio", label: "keep" });
      await routerClip.stopAll();
    }

    // 2c. disposeMicrophone(serial) while lookup is pending invalidates the pending socket even
    //     when no injector existed yet.
    {
      let resolveForDispose!: (list: Device[]) => void;
      const disposeInjectors = new MicInjectors({
        create: (serial) => new MicInjector(serial, { isRecording: async () => false }),
        readBootId: () => null,
      });
      const routerDispose = createRouter(
        {},
        {
          micInjectors: disposeInjectors,
          listDevices: () =>
            new Promise<Device[]>((resolve) => {
              resolveForDispose = resolve;
            }),
          listAllDevices: async () => singleEmulator,
          createApp: async () => ({}) as EmuApp,
        },
      );
      const late = fakeMicSocket();
      const pending = routerDispose.attachMicrophoneWebSocket(late.socket, { request: upgrade() });
      await routerDispose.disposeMicrophone(SERIAL);
      resolveForDispose(singleEmulator);
      await pending;
      expect(late.closed).toEqual({ code: 1001, reason: "shutdown" });
      expect(disposeInjectors.status(SERIAL)).toMatchObject({
        stream: "idle",
        source: { kind: "silence" },
      });
      await routerDispose.stopAll();
    }

    // 2d. Source ordering across async lookups: a slower older socket cannot replace a newer
    //     socket or override a newer HTTP DELETE.
    {
      let releaseFirst!: (list: Device[]) => void;
      let calls = 0;
      const orderInjectors = new MicInjectors({
        create: (serial) => new MicInjector(serial, { isRecording: async () => false }),
        readBootId: () => null,
      });
      const routerOrder = createRouter(
        {},
        {
          micInjectors: orderInjectors,
          listDevices: () => {
            calls++;
            if (calls === 1) {
              return new Promise<Device[]>((resolve) => {
                releaseFirst = resolve;
              });
            }
            return Promise.resolve(singleEmulator);
          },
          listAllDevices: async () => singleEmulator,
          createApp: async () => ({}) as EmuApp,
        },
      );
      const slowFirst = fakeMicSocket();
      const pendingFirst = routerOrder.attachMicrophoneWebSocket(slowFirst.socket, {
        request: upgrade("?label=first"),
      });
      const fastSecond = fakeMicSocket();
      await routerOrder.attachMicrophoneWebSocket(fastSecond.socket, {
        request: upgrade("?label=second"),
      });
      releaseFirst(singleEmulator);
      await pendingFirst;
      expect(slowFirst.closed).toEqual({ code: 1000, reason: "replaced" });
      expect(fastSecond.closed).toBeNull();
      expect(orderInjectors.status(SERIAL).source).toMatchObject({
        kind: "stream",
        label: "second",
      });

      // Now test delayed socket vs HTTP DELETE.
      let releaseThird!: (list: Device[]) => void;
      const prevCalls = calls;
      const slowThird = fakeMicSocket();
      // Next lookup (calls === prevCalls + 1) stalls, while DELETE runs immediately on explicit device.
      const orderInjectors2 = new MicInjectors({
        create: (serial) => new MicInjector(serial, { isRecording: async () => false }),
        readBootId: () => null,
      });
      let lookupCount = 0;
      const routerDel = createRouter(
        {},
        {
          micInjectors: orderInjectors2,
          listDevices: () => {
            lookupCount++;
            if (lookupCount === 1) {
              return new Promise<Device[]>((resolve) => {
                releaseThird = resolve;
              });
            }
            return Promise.resolve(singleEmulator);
          },
          listAllDevices: async () => singleEmulator,
          createApp: async () => ({}) as EmuApp,
        },
      );
      const pendingThird = routerDel.attachMicrophoneWebSocket(slowThird.socket, {
        request: upgrade("?label=third"),
      });
      const del = await routerDel.handleRequest(
        new Request(`http://router.test/api/microphone/audio?device=${SERIAL}`, {
          method: "DELETE",
        }),
      );
      expect(del!.status).toBe(200);
      releaseThird(singleEmulator);
      await pendingThird;
      expect(slowThird.closed).toEqual({ code: 1000, reason: "replaced" });
      expect(orderInjectors2.status(SERIAL).source).toEqual({ kind: "silence" });
      expect(prevCalls).toBeGreaterThan(0);
      await routerDel.stopAll();
      await routerOrder.stopAll();
    }

    // 2e. Live socket closes when the emulator goes offline or changes boot, so it cannot stream
    //     into a new emulator on the same serial.
    {
      let bootId: string | null = "pid_100.ini:1000:8554";
      let onlineDevices: Device[] = singleEmulator;
      const bootInjectors: MicInjectors = new MicInjectors({
        create: (serial) =>
          new MicInjector(serial, {
            isRecording: async () => false,
            verifyBoot: () => bootInjectors.verifyBoot(serial),
          }),
        readBootId: () => bootId,
      });
      const routerBoot = createRouter(
        {},
        {
          micInjectors: bootInjectors,
          listDevices: async () => onlineDevices,
          listAllDevices: async () => onlineDevices,
          createApp: async () => ({}) as EmuApp,
        },
      );
      const live = fakeMicSocket();
      await routerBoot.attachMicrophoneWebSocket(live.socket, { request: upgrade("?label=boot1") });
      expect(live.closed).toBeNull();

      // Emulator disappears and router observes it offline -> live socket closes immediately.
      onlineDevices = [];
      bootId = null;
      await routerBoot.handleRequest(new Request("http://router.test/api/devices"));
      expect(live.sent.at(-1)).toEqual({ type: "mic-stopped", reason: "shutdown" });
      expect(live.closed).toEqual({ code: 1001, reason: "shutdown" });

      // A new boot returns on the same serial: old socket stays closed and injector is idle.
      onlineDevices = singleEmulator;
      bootId = "pid_200.ini:2000:8554";
      expect(bootInjectors.status(SERIAL)).toMatchObject({
        stream: "idle",
        source: { kind: "silence" },
      });

      // A fresh socket on the new boot must succeed immediately (syncBoot must not cancel it).
      const rebooted = fakeMicSocket();
      await routerBoot.attachMicrophoneWebSocket(rebooted.socket, {
        request: upgrade("?label=boot2"),
      });
      expect(rebooted.closed).toBeNull();
      expect(rebooted.sent[0]).toMatchObject({
        type: "mic-status",
        microphone: { serial: SERIAL, source: { kind: "stream", label: "boot2" } },
      });

      // Direct online boot change with NO intervening /api/devices or verifyBoot: syncBoot on
      // attach must dispose the stale boot2 socket without cancelling the new boot3 socket.
      bootId = "pid_250.ini:2500:8554";
      const directReboot = fakeMicSocket();
      await routerBoot.attachMicrophoneWebSocket(directReboot.socket, {
        request: upgrade("?label=boot3"),
      });
      expect(rebooted.sent.at(-1)).toEqual({ type: "mic-stopped", reason: "shutdown" });
      expect(rebooted.closed).toEqual({ code: 1001, reason: "shutdown" });
      expect(directReboot.closed).toBeNull();
      expect(directReboot.sent[0]).toMatchObject({
        type: "mic-status",
        microphone: { serial: SERIAL, source: { kind: "stream", label: "boot3" } },
      });
      await routerBoot.stopAll();
    }

    // 2f. Live socket whose gRPC stream fails after an emulator reboot closes via verifyBoot
    //     without deadlocking or waiting for /api/devices, and the next socket attaches cleanly.
    {
      let bootId: string | null = "pid_300.ini:3000:8554";
      let failStream!: (error: Error) => void;
      const bootInjectors: MicInjectors = new MicInjectors({
        create: (serial) =>
          new MicInjector(serial, {
            isRecording: async () => true,
            openStream: async (): Promise<AudioInjectionStream> => ({
              done: new Promise<void>((_resolve, reject) => {
                failStream = reject;
              }),
              write: async () => {},
              end: async () => {},
            }),
            verifyBoot: () => bootInjectors.verifyBoot(serial),
            log: () => {},
          }),
        readBootId: () => bootId,
      });
      const routerBoot = createRouter(
        {},
        {
          micInjectors: bootInjectors,
          listDevices: async () => singleEmulator,
          listAllDevices: async () => singleEmulator,
          createApp: async () => ({}) as EmuApp,
        },
      );
      const live = fakeMicSocket();
      await routerBoot.attachMicrophoneWebSocket(live.socket, { request: upgrade("?label=bootA") });
      await waitFor(() => typeof failStream === "function", "openStream to be called");

      bootId = "pid_400.ini:4000:8554";
      failStream(new Error("emulator crashed"));
      await waitFor(() => live.closed !== null, "live socket to close on verifyBoot");
      expect(live.sent.at(-1)).toEqual({ type: "mic-stopped", reason: "shutdown" });
      expect(live.closed).toEqual({ code: 1001, reason: "shutdown" });

      // Next socket directly on the new boot (no intervening /api/devices call) must succeed.
      const next = fakeMicSocket();
      await routerBoot.attachMicrophoneWebSocket(next.socket, { request: upgrade("?label=bootB") });
      expect(next.closed).toBeNull();
      expect(next.sent[0]).toMatchObject({
        type: "mic-status",
        microphone: { serial: SERIAL, source: { kind: "stream", label: "bootB" } },
      });
      await routerBoot.stopAll();
    }

    // 2f-ii. Live socket closes with mic-stopped: shutdown when boot switches during reconnect
    //        prepareStream, and the new boot receives no samples from the old socket.
    {
      let bootId: string | null = "pid_310.ini:3100:8554";
      let prepareCalls = 0;
      let notifySecondPrepare!: () => void;
      const secondPrepareStarted = new Promise<void>((resolve) => {
        notifySecondPrepare = resolve;
      });
      let releaseSecondPrepare!: () => void;
      let failStream!: (error: Error) => void;
      const openedBoots: Array<string | null> = [];
      const packetsByBoot = new Map<string, Buffer[]>();
      const bootInjectors: MicInjectors = new MicInjectors({
        create: (serial) =>
          new MicInjector(serial, {
            openAfterRecordingMs: 0,
            isRecording: async () => true,
            prepareStream: async () => {
              prepareCalls++;
              if (prepareCalls === 2) {
                notifySecondPrepare();
                await new Promise<void>((resolve) => {
                  releaseSecondPrepare = resolve;
                });
              }
            },
            openStream: async (): Promise<AudioInjectionStream> => {
              const ownerBoot = bootId;
              openedBoots.push(ownerBoot);
              const packets = packetsByBoot.get(ownerBoot ?? "unknown") ?? [];
              packetsByBoot.set(ownerBoot ?? "unknown", packets);
              return {
                done: new Promise<void>((_resolve, reject) => {
                  failStream = reject;
                }),
                write: async (audio) => {
                  packets.push(Buffer.from(audio));
                },
                end: async () => {},
              };
            },
            verifyBoot: () => bootInjectors.verifyBoot(serial),
            log: () => {},
          }),
        readBootId: () => bootId,
      });
      const routerBoot = createRouter(
        {},
        {
          micInjectors: bootInjectors,
          listDevices: async () => singleEmulator,
          listAllDevices: async () => singleEmulator,
          createApp: async () => ({}) as EmuApp,
        },
      );
      const live = fakeMicSocket();
      await routerBoot.attachMicrophoneWebSocket(live.socket, { request: upgrade("?label=bootA") });
      await waitFor(() => openedBoots.length === 1, "initial stream to open on boot A");

      // Fail stream while boot A is still current so catch passes verifyBoot and reconnects.
      failStream(new Error("transient grpc failure"));
      await secondPrepareStarted;
      expect(live.closed).toBeNull();

      // Switch to boot B during reconnect prepareStream, then let prepareStream finish.
      bootId = "pid_410.ini:4100:8554";
      releaseSecondPrepare();
      await waitFor(
        () => live.closed !== null,
        "live socket to close after prepareStream verifyBoot",
      );
      expect(live.sent.at(-1)).toEqual({ type: "mic-stopped", reason: "shutdown" });
      expect(live.closed).toEqual({ code: 1001, reason: "shutdown" });

      // Sending more PCM on the old socket must not reach boot B.
      live.binary(encodeMicPcmFrame(constantPcm(40, 1_000), 44_100));
      await Bun.sleep(30);
      expect(openedBoots).toEqual(["pid_310.ini:3100:8554"]);
      expect(packetsByBoot.get("pid_410.ini:4100:8554") ?? []).toEqual([]);

      // A new socket on boot B attaches cleanly.
      const next = fakeMicSocket();
      await routerBoot.attachMicrophoneWebSocket(next.socket, { request: upgrade("?label=bootB") });
      expect(next.closed).toBeNull();
      expect(next.sent[0]).toMatchObject({
        type: "mic-status",
        microphone: { serial: SERIAL, source: { kind: "stream", label: "bootB" } },
      });
      await routerBoot.stopAll();
    }

    // 2g. When injectAudio rejects with grpc-status 9 (another Hub holds the stream), the live
    //     socket receives the busy error and mic-stopped and closes instead of staying open.
    {
      const busyInjectors = new MicInjectors({
        create: (serial) =>
          new MicInjector(serial, {
            isRecording: async () => true,
            openStream: async () => {
              throw new Error("injectAudio failed with grpc-status 9");
            },
            log: () => {},
          }),
        readBootId: () => null,
      });
      const routerBusy = createRouter(
        {},
        {
          micInjectors: busyInjectors,
          listDevices: async () => singleEmulator,
          listAllDevices: async () => singleEmulator,
          createApp: async () => ({}) as EmuApp,
        },
      );
      const live = fakeMicSocket();
      await routerBusy.attachMicrophoneWebSocket(live.socket, { request: upgrade("?label=busy") });
      await waitFor(() => live.closed !== null, "live socket to close on busy error");
      expect(live.sent.slice(-2)).toEqual([
        { type: "error", error: MIC_BUSY_ERROR },
        { type: "mic-stopped", reason: "stopped" },
      ]);
      expect(live.closed).toEqual({ code: 1000, reason: "stopped" });
      expect(busyInjectors.status(SERIAL)).toMatchObject({
        stream: "idle",
        source: { kind: "silence" },
        lastError: MIC_BUSY_ERROR,
      });
      await routerBusy.stopAll();
    }

    // 3. stopAll() while resolveSerial is pending refuses with 1001 and creates no injector.
    let resolveForStop!: (list: Device[]) => void;
    const stopInjectors = new MicInjectors({ readBootId: () => null });
    const router3 = createRouter(
      {},
      {
        micInjectors: stopInjectors,
        listDevices: () =>
          new Promise<Device[]>((resolve) => {
            resolveForStop = resolve;
          }),
        listAllDevices: async () => singleEmulator,
        createApp: async () => ({}) as EmuApp,
      },
    );
    const duringStop = fakeMicSocket();
    const pendingStop = router3.attachMicrophoneWebSocket(duringStop.socket, {
      request: upgrade(),
    });
    const stopping = router3.stopAll();
    resolveForStop(singleEmulator);
    await Promise.all([pendingStop, stopping]);
    expect(duringStop.closed?.code).toBe(1001);
    expect(stopInjectors.status(SERIAL).stream).toBe("idle");
    await router.stopAll();
  });

  test("rejects ambiguous multi-device targets and cross-origin browser upgrades", async () => {
    const twoEmulators: Device[] = [
      { serial: SERIAL, state: "device" },
      { serial: "emulator-5556", state: "device" },
    ];
    // Ambiguous fleet without ?device= or prior selection is refused.
    const fleet = routerFor(twoEmulators);
    const ambiguous = fakeMicSocket();
    await fleet.router.attachMicrophoneWebSocket(ambiguous.socket, { request: upgrade() });
    expect(ambiguous.closed).toEqual({ code: 1008, reason: "device unavailable" });
    expect(ambiguous.sent[0]).toMatchObject({ type: "error" });
    expect(String(ambiguous.sent[0]?.error)).toContain("Multiple Android devices");
    expect(fleet.injectors.status(SERIAL).stream).toBe("idle");

    // Mixed fleet (emulator + physical) without ?device= or prior selection is also refused.
    const mixed = routerFor(devices);
    const ambiguousMixed = fakeMicSocket();
    await mixed.router.attachMicrophoneWebSocket(ambiguousMixed.socket, { request: upgrade() });
    expect(ambiguousMixed.closed).toEqual({ code: 1008, reason: "device unavailable" });
    await mixed.router.stopAll();

    // Pre-selected default serial resolves without ?device= even in a multi-device fleet.
    const pinned = routerFor(twoEmulators, { serial: "emulator-5556" });
    const pinnedSocket = fakeMicSocket();
    await pinned.router.attachMicrophoneWebSocket(pinnedSocket.socket, { request: upgrade() });
    expect(pinnedSocket.sent[0]).toMatchObject({
      type: "mic-status",
      microphone: { serial: "emulator-5556" },
    });
    await pinned.router.stopAll();

    // Cross-origin upgrade is rejected even when no session token is configured.
    const open = routerFor(singleEmulator, { allowedOrigins: ["https://allowed.test"] });
    const evil = fakeMicSocket();
    await open.router.attachMicrophoneWebSocket(evil.socket, {
      request: upgrade("/ws/microphone", { origin: "https://evil.test" }),
    });
    expect(evil.closed).toEqual({ code: 1008, reason: "forbidden origin" });
    expect(open.injectors.status(SERIAL).stream).toBe("idle");

    // Same-origin and explicitly configured --cors-origin upgrades succeed.
    for (const origin of ["http://router.test", "https://allowed.test"]) {
      const ok = fakeMicSocket();
      await open.router.attachMicrophoneWebSocket(ok.socket, {
        request: upgrade("/ws/microphone", { origin }),
      });
      expect(ok.sent[0]?.type).toBe("mic-status");
    }
    await open.router.stopAll();
    await fleet.router.stopAll();
  });

  test("a malformed frame gets an error and the socket stays usable", async () => {
    const { router, recorder } = routerFor(singleEmulator);
    const injector = recorder.injectors.get(SERIAL);
    const client = fakeMicSocket();
    await router.attachMicrophoneWebSocket(client.socket, { request: upgrade() });
    await waitFor(() => injector.status().stream === "streaming", "the call to open");

    const badRate = new Uint8Array(8);
    new DataView(badRate.buffer).setUint32(0, 1_000, true);
    for (const send of [
      () => client.binary(new Uint8Array(2)),
      () => client.binary(badRate),
      () => client.text("{"),
      () => client.text(JSON.stringify({ type: "play" })),
      () => client.text(JSON.stringify(["stop"])),
    ]) {
      const before = client.sent.length;
      send();
      expect(client.sent.length).toBe(before + 1);
      expect(parseWsMicServerMessage(client.sent.at(-1))).toMatchObject({ type: "error" });
    }
    expect(client.closed).toBeNull();
    client.binary(encodeMicPcmFrame(constantPcm(40, 600), 44_100));
    await waitFor(() => recorder.heard(300), "audio after the errors");
    await router.stopAll();
  });

  test("discards early binary PCM received before socket attachment even if recording resumes before lookup finishes", async () => {
    let recording = false;
    const packets: Buffer[] = [];
    const injectors = new MicInjectors({
      create: (serial) =>
        new MicInjector(serial, {
          openAfterRecordingMs: 0,
          isRecording: async () => recording,
          openStream: async (): Promise<AudioInjectionStream> => ({
            done: new Promise<void>(() => {}),
            write: async (audio) => {
              packets.push(Buffer.from(audio));
            },
            end: async () => {},
          }),
          log: () => {},
        }),
      readBootId: () => null,
    });

    // Open and pause the injector first so recording resumes immediately on poll.
    const injector = injectors.get(SERIAL);
    recording = true;
    injector.play(constantPcm(40, 200), { label: "seed" });
    await waitFor(() => injector.status().stream === "streaming", "initial stream to open");
    recording = false;
    await waitFor(() => injector.status().stream === "paused", "injector to pause");

    let resolveDevices!: (list: Device[]) => void;
    const router = createRouter(
      {},
      {
        micInjectors: injectors,
        listDevices: () =>
          new Promise<Device[]>((resolve) => {
            resolveDevices = resolve;
          }),
        listAllDevices: async () => singleEmulator,
        createApp: async () => ({}) as EmuApp,
      },
    );

    // Oversized early binary frames still close 1009 before lookup resolves.
    const oversized = fakeMicSocket();
    const pendingOversized = router.attachMicrophoneWebSocket(oversized.socket, {
      request: upgrade(),
    });
    oversized.binary(new Uint8Array(MAX_MIC_WS_FRAME_BYTES + 1));
    expect(oversized.closed).toEqual({ code: 1009, reason: "message too large" });
    resolveDevices(singleEmulator);
    await pendingOversized;

    const client = fakeMicSocket();
    const pending = router.attachMicrophoneWebSocket(client.socket, { request: upgrade() });

    // Send 60 ms of non-zero PCM while nothing is recording and device lookup is pending.
    const preAttachFrame = encodeMicPcmFrame(constantPcm(20, 1_000), 44_100);
    client.binary(preAttachFrame);
    client.binary(preAttachFrame);
    client.binary(preAttachFrame);

    // Recording resumes (and finishes draining any stop carryover) before device lookup completes.
    packets.length = 0;
    recording = true;
    await waitFor(() => packets.length > 0, "new recording to actively consume packets");
    packets.length = 0;
    resolveDevices(singleEmulator);
    await pending;

    expect(client.closed).toBeNull();
    expect(client.sent[0]).toMatchObject({
      type: "mic-status",
      microphone: { serial: SERIAL, source: { kind: "stream" } },
    });

    // Wait for packets to flow without sending any more audio; none of the pre-attach 1_000 (500)
    // samples may reach the recording.
    const countAtAttach = packets.length;
    await waitFor(() => packets.length >= countAtAttach + 4, "post-attach packets");
    const hasSample = (bufs: Buffer[], value: number) =>
      bufs.some((packet) => {
        for (let offset = 0; offset < packet.length; offset += 2) {
          if (packet.readInt16LE(offset) === value) return true;
        }
        return false;
      });
    expect(hasSample(packets, 500)).toBe(false);

    // Fresh PCM sent after mic-status is delivered normally.
    const countBeforeFresh = packets.length;
    client.binary(encodeMicPcmFrame(constantPcm(60, 1_200), 44_100));
    await waitFor(() => hasSample(packets.slice(countBeforeFresh), 600), "fresh post-attach PCM");
    await router.stopAll();
  });

  test("allows explicitly targeted DELETE during an ADB disconnect while keeping the gRPC call open", async () => {
    const bootId = "pid_550.ini:5500:8554";
    let onlineDevices: Device[] = singleEmulator;
    const packets: Buffer[] = [];
    let opened = 0;
    let ended = 0;
    const injectors = new MicInjectors({
      create: (serial) =>
        new MicInjector(serial, {
          openAfterRecordingMs: 0,
          isRecording: async () => true,
          openStream: async (): Promise<AudioInjectionStream> => {
            opened++;
            return {
              done: new Promise<void>(() => {}),
              write: async (audio) => {
                packets.push(Buffer.from(audio));
              },
              end: async () => {
                ended++;
              },
            };
          },
          log: () => {},
        }),
      readBootId: () => bootId,
    });
    const router = createRouter(
      {},
      {
        micInjectors: injectors,
        listDevices: async () => onlineDevices,
        listAllDevices: async () => onlineDevices,
        createApp: async () => ({}) as EmuApp,
      },
    );

    const live = fakeMicSocket();
    await router.attachMicrophoneWebSocket(live.socket, { request: upgrade("?label=live") });
    await waitFor(() => injectors.status(SERIAL).stream === "streaming", "gRPC stream to open");

    // Simulate an ADB disconnect with the emulator process/boot unchanged.
    onlineDevices = [];
    const offlineList = await router.handleRequest(new Request("http://router.test/api/devices"));
    expect(offlineList!.status).toBe(200);
    expect(ended).toBe(0);
    expect(live.closed).toBeNull();

    // Unknown/offline serials without an existing injector are still rejected without recording
    // per-serial operation bookkeeping.
    const unknownDel = await router.handleRequest(
      new Request("http://router.test/api/microphone/audio?device=emulator-9999", {
        method: "DELETE",
      }),
    );
    expect(unknownDel!.status).toBe(503);
    expect(injectors.isOperationCurrent("emulator-9999", 0)).toBe(true);

    // Explicit DELETE clears the source and closes the live socket while keeping injectAudio open.
    const cleared = await router.handleRequest(
      new Request(`http://router.test/api/microphone/audio?device=${SERIAL}`, {
        method: "DELETE",
      }),
    );
    expect(cleared!.status).toBe(200);
    expect(await cleared!.json()).toMatchObject({
      ok: true,
      microphone: {
        serial: SERIAL,
        stream: "streaming",
        source: { kind: "silence" },
      },
    });
    expect(live.sent.at(-1)).toEqual({ type: "mic-stopped", reason: "stopped" });
    expect(live.closed).toEqual({ code: 1000, reason: "stopped" });
    expect(opened).toBe(1);
    expect(ended).toBe(0);

    // After ADB recovers, the closed socket cannot inject audio and the gRPC call is still open.
    onlineDevices = singleEmulator;
    packets.length = 0;
    live.binary(encodeMicPcmFrame(constantPcm(40, 1_000), 44_100));
    await waitFor(() => packets.length >= 3, "silence packets after recovery");
    expect(packets.every((packet) => packet.every((byte) => byte === 0))).toBe(true);
    expect(opened).toBe(1);
    expect(ended).toBe(0);
    await router.stopAll();
  });
});

describe("microphone socket adapters", () => {
  test("fromWsMicSocket turns each ws payload into bytes or text", () => {
    const ws = Object.assign(new EventEmitter(), {
      sent: [] as unknown[],
      closed: null as unknown,
      send(data: string) {
        ws.sent.push(data);
      },
      close(code?: number, reason?: string) {
        ws.closed = { code, reason };
      },
    });
    const socket = fromWsMicSocket(ws);
    const binary: number[][] = [];
    const text: string[] = [];
    let closes = 0;
    socket.onBinaryMessage((data) => {
      expect(data).toBeInstanceOf(Uint8Array);
      binary.push(Array.from(data));
    });
    socket.onTextMessage((data) => text.push(data));
    socket.onClose(() => closes++);

    ws.emit("message", Buffer.from([1, 2]), true);
    ws.emit("message", new Uint8Array([3, 4]).buffer, true);
    ws.emit("message", new Uint8Array([5, 6]), true);
    ws.emit("message", [Buffer.from([7]), Buffer.from([8, 9])], true);
    ws.emit("message", Buffer.from('{"type":"stop"}'), false);
    ws.emit("message", "plain", false);
    ws.emit("close");
    socket.send("hello");
    socket.close(1000, "done");

    expect(binary).toEqual([
      [1, 2],
      [3, 4],
      [5, 6],
      [7, 8, 9],
    ]);
    expect(text).toEqual(['{"type":"stop"}', "plain"]);
    expect(closes).toBe(1);
    expect(ws.sent).toEqual(["hello"]);
    expect(ws.closed).toEqual({ code: 1000, reason: "done" });
  });

  test("fromBunMicSocket stores handlers where server.ts dispatches them", () => {
    const calls: unknown[] = [];
    const ws = {
      data: {} as { handlers?: Record<string, (value?: unknown) => void> },
      send(data: string) {
        calls.push(["send", data]);
        return data.length;
      },
      close(code?: number, reason?: string) {
        calls.push(["close", code, reason]);
      },
    };
    const socket = fromBunMicSocket(ws);
    socket.onBinaryMessage((data) => calls.push(["binary", Array.from(data)]));
    socket.onTextMessage((data) => calls.push(["text", data]));
    socket.onClose(() => calls.push(["closed"]));
    ws.data.handlers!.binary!(new Uint8Array([1]));
    ws.data.handlers!.text!("x");
    ws.data.handlers!.close!();
    socket.send("y");
    socket.close(1001, "bye");
    expect(calls).toEqual([
      ["binary", [1]],
      ["text", "x"],
      ["closed"],
      ["send", "y"],
      ["close", 1001, "bye"],
    ]);
  });
});

function fakeSession(serial: string): {
  session: EmuSession;
  failVideo: (message: string) => void;
} {
  let resolveEnd: (value: null) => void = () => {};
  const end = new Promise<null>((resolve) => {
    resolveEnd = resolve;
  });
  const fatalListeners = new Set<(failure: { message: string }) => void>();
  const controls = new ControlInputQueue({ writer: { async write() {} } });
  const session: EmuSession = {
    mode: "scrcpy",
    inputSource: "scrcpy",
    serial,
    meta: { deviceName: serial, codecId: "h264", width: 720, height: 1280 },
    controls,
    readFrame: () => end,
    onFatal: (listener) => {
      fatalListeners.add(listener);
      return () => fatalListeners.delete(listener);
    },
    async close() {
      controls.close();
      resolveEnd(null);
    },
  };
  return {
    session,
    failVideo: (message: string) => {
      for (const listener of fatalListeners) listener({ message });
    },
  };
}

async function standalone(
  serial = SERIAL,
  options?: { readBootId?: (serial: string) => string | null },
) {
  const recorder = recordingInjectors(options);
  let failVideo: (message: string) => void = () => {};
  let online = true;
  const stoppedEmulators: string[] = [];
  const started = await startServer(
    { serial, host: "127.0.0.1", port: 0, token: TOKEN },
    {
      openSession: async () => {
        const fake = fakeSession(serial);
        failVideo = fake.failVideo;
        return fake.session;
      },
      listDevices: async () => (online ? [{ serial, state: "device" }] : []),
      readOrientation: readNoOrientation,
      stopEmulator: async (target) => {
        stoppedEmulators.push(target);
      },
      micInjectors: recorder.injectors,
    },
  );
  const base = `127.0.0.1:${started.server.port}`;
  return {
    started,
    recorder,
    base,
    failVideo: (msg: string) => failVideo(msg),
    setOnline: (value: boolean) => {
      online = value;
    },
    stoppedEmulators,
  };
}

type BrowserClient = {
  socket: WebSocket;
  messages: Array<Record<string, unknown>>;
  closed: Promise<{ code: number; reason: string }>;
};

async function openBrowserClient(url: string): Promise<BrowserClient> {
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";
  const messages: Array<Record<string, unknown>> = [];
  socket.addEventListener("message", (event) => {
    if (typeof event.data === "string") messages.push(JSON.parse(event.data));
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    socket.addEventListener("close", (event) =>
      resolve({ code: event.code, reason: event.reason }),
    ),
  );
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", () => reject(new Error(`could not open ${url}`)), {
      once: true,
    });
  });
  await waitFor(() => messages.length > 0, "the first status");
  return { socket, messages, closed };
}

describe("standalone server /ws/microphone", () => {
  test("streams PCM, displaces the older socket, and closes oversized frames", async () => {
    const { started, recorder, base } = await standalone();
    try {
      const first = await openBrowserClient(
        `ws://${base}/ws/microphone?token=${TOKEN}&sampleRate=48000&label=tab`,
      );
      expect(first.messages[0]).toMatchObject({
        type: "mic-status",
        microphone: {
          serial: SERIAL,
          source: { kind: "stream", label: "tab", sampleRate: 48_000 },
        },
      });
      const injector = recorder.injectors.get(SERIAL);
      await waitFor(() => injector.status().stream === "streaming", "the call to open");
      first.socket.send(encodeMicPcmFrame(constantPcm(60, 1_200, 48_000), 48_000));
      await waitFor(() => recorder.heard(600), "48 kHz audio on the call");

      // A browser's text frame works too.
      first.socket.send("{");
      await waitFor(() => first.messages.at(-1)?.type === "error", "an error reply");

      const second = await openBrowserClient(`ws://${base}/ws/microphone?token=${TOKEN}`);
      expect(await first.closed).toEqual({ code: 1000, reason: "replaced" });
      expect(first.messages.at(-1)).toEqual({ type: "mic-stopped", reason: "replaced" });

      // The HTTP stop displaces a socket on the standalone server too.
      const cleared = await fetch(`http://${base}/api/microphone/audio?token=${TOKEN}`, {
        method: "DELETE",
      });
      expect(cleared.status).toBe(200);
      expect(await second.closed).toEqual({ code: 1000, reason: "stopped" });

      const third = await openBrowserClient(`ws://${base}/ws/microphone?token=${TOKEN}`);
      third.socket.send(new Uint8Array(MAX_MIC_WS_FRAME_BYTES + 1));
      expect(await third.closed).toEqual({ code: 1009, reason: "message too large" });
      expect(injector.status().source).toEqual({ kind: "silence" });
      expect(injector.status().stream).toBe("streaming");
      expect(recorder.ended()).toBe(0);
    } finally {
      await started.stop();
    }
  });

  test("closes a live socket as a shutdown when the server stops", async () => {
    const { started, base } = await standalone();
    const client = await openBrowserClient(`ws://${base}/ws/microphone?token=${TOKEN}`);
    const stopping = started.stop();
    const closed = await client.closed;
    await stopping;
    // The injectors stop before the listener, so the client hears why.
    expect(client.messages.at(-1)).toEqual({ type: "mic-stopped", reason: "shutdown" });
    // Bun 1.3.14 delivers close code 1000 for ServerWebSocket.close(1001, ...);
    // Bun 1.4+ preserves 1001. Unit tests above assert close(1001, "shutdown") directly.
    expect([1000, 1001]).toContain(closed.code);
    expect(closed.reason).toBe("shutdown");
  });

  test("applies the token, origin, option, and device gates before the upgrade", async () => {
    const { started, base } = await standalone();
    try {
      const plain = (path: string, headers: Record<string, string> = {}) =>
        fetch(`http://${base}${path}`, { headers });
      expect((await plain("/ws/microphone")).status).toBe(401);
      expect(
        (await plain(`/ws/microphone?token=${TOKEN}`, { origin: "http://evil.test" })).status,
      ).toBe(403);
      expect((await plain(`/ws/microphone?token=${TOKEN}&sampleRate=5`)).status).toBe(400);
      expect((await plain(`/ws/microphone?token=${TOKEN}&label=${"x".repeat(201)}`)).status).toBe(
        400,
      );
    } finally {
      await started.stop();
    }

    const physical = await standalone(PHYSICAL);
    try {
      const response = await fetch(`http://${physical.base}/ws/microphone?token=${TOKEN}`);
      expect(response.status).toBe(409);
      expect(((await response.json()) as { error: string }).error).toContain("emulator");
    } finally {
      await physical.started.stop();
    }
  });

  test("allows /ws/microphone after a fatal video capture error, but refuses after emulator stop", async () => {
    const { started, recorder, base, failVideo, stoppedEmulators } = await standalone();
    try {
      // Trigger a fatal video capture error (aborts video DeviceContext while emulator stays online).
      failVideo("scrcpy crashed");
      const healthResponse = await fetch(`http://${base}/health?token=${TOKEN}`);
      expect(healthResponse.status).toBe(503);

      // Microphone socket must still upgrade and stream PCM independently of video.
      const client = await openBrowserClient(`ws://${base}/ws/microphone?token=${TOKEN}`);
      const injector = recorder.injectors.get(SERIAL);
      await waitFor(() => injector.status().stream === "streaming", "the call to open");
      client.socket.send(encodeMicPcmFrame(constantPcm(60, 800), 44_100));
      await waitFor(() => recorder.heard(400), "PCM after video capture failure");

      // Stopping the emulator via /api/avds/stop closes the live socket and rejects new upgrades.
      const stopRes = await fetch(`http://${base}/api/avds/stop?token=${TOKEN}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ serial: SERIAL }),
      });
      expect(stopRes.status).toBe(200);
      expect(stoppedEmulators).toEqual([SERIAL]);
      await client.closed;
      expect(client.messages.at(-1)).toEqual({ type: "mic-stopped", reason: "shutdown" });

      const afterStop = await fetch(`http://${base}/ws/microphone?token=${TOKEN}`);
      expect(afterStop.status).toBe(409);
      expect(((await afterStop.json()) as { error: string }).error).toContain("stopped");
    } finally {
      await started.stop();
    }
  });

  test("rejects microphone uploads and sockets when video is terminal and emulator went offline, but allows DELETE", async () => {
    const { started, recorder, base, failVideo, setOnline } = await standalone();
    try {
      // Load a looping clip before the emulator disconnects.
      const loaded = await fetch(
        `http://${base}/api/microphone/audio?token=${TOKEN}&loop=true&label=before-offline`,
        { method: "POST", body: wav() },
      );
      expect(loaded.status).toBe(200);
      expect(recorder.injectors.status(SERIAL).source).toMatchObject({
        kind: "audio",
        label: "before-offline",
      });

      // Simulate the emulator closing outside serve-emu: capture ends and ADB no longer lists it.
      setOnline(false);
      failVideo("emulator window closed");

      // DELETE clears local microphone state even while the emulator is offline.
      const cleared = await fetch(`http://${base}/api/microphone/audio?token=${TOKEN}`, {
        method: "DELETE",
      });
      expect(cleared.status).toBe(200);
      expect(recorder.injectors.status(SERIAL).source).toEqual({ kind: "silence" });

      const upload = await fetch(
        `http://${base}/api/microphone/audio?token=${TOKEN}&loop=true&label=stale`,
        { method: "POST", body: wav() },
      );
      expect(upload.status).toBe(409);
      expect(((await upload.json()) as { error: string }).error).toContain("not connected");
      // No audio clip was queued onto the disconnected serial.
      expect(recorder.injectors.status(SERIAL).source).toEqual({ kind: "silence" });

      const wsUpgrade = await fetch(`http://${base}/ws/microphone?token=${TOKEN}`);
      expect(wsUpgrade.status).toBe(409);
      expect(((await wsUpgrade.json()) as { error: string }).error).toContain("not connected");

      // While online after a video failure, uploads and sockets still work.
      setOnline(true);
      const onlineUpload = await fetch(
        `http://${base}/api/microphone/audio?token=${TOKEN}&loop=false&label=recovered`,
        { method: "POST", body: wav() },
      );
      expect(onlineUpload.status).toBe(200);
      expect(recorder.injectors.status(SERIAL).source).toMatchObject({
        kind: "audio",
        label: "recovered",
      });
    } finally {
      await started.stop();
    }
  });

  test("allows a fresh /ws/microphone after an online boot change and DELETE after offline boot loss", async () => {
    let bootId: string | null = "pid_500.ini:5000:8554";
    const { started, recorder, base, setOnline, failVideo } = await standalone(SERIAL, {
      readBootId: () => bootId,
    });
    try {
      const first = await openBrowserClient(`ws://${base}/ws/microphone?token=${TOKEN}&label=b1`);
      expect(first.messages[0]).toMatchObject({
        type: "mic-status",
        microphone: { serial: SERIAL, source: { kind: "stream", label: "b1" } },
      });

      // Emulator reboots on the same serial; the very next /ws/microphone must succeed.
      bootId = "pid_600.ini:6000:8554";
      const second = await openBrowserClient(`ws://${base}/ws/microphone?token=${TOKEN}&label=b2`);
      expect(await first.closed).toMatchObject({ reason: "shutdown" });
      expect(first.messages.at(-1)).toEqual({ type: "mic-stopped", reason: "shutdown" });
      expect(second.messages[0]).toMatchObject({
        type: "mic-status",
        microphone: { serial: SERIAL, source: { kind: "stream", label: "b2" } },
      });

      // Emulator exits (bootId becomes null and ADB drops it); DELETE must return 200 silence.
      bootId = null;
      setOnline(false);
      failVideo("emulator closed");
      const cleared = await fetch(`http://${base}/api/microphone/audio?token=${TOKEN}`, {
        method: "DELETE",
      });
      expect(cleared.status).toBe(200);
      expect(await second.closed).toMatchObject({ reason: "shutdown" });
      expect(recorder.injectors.status(SERIAL)).toMatchObject({
        stream: "idle",
        source: { kind: "silence" },
      });
    } finally {
      await started.stop();
    }
  });

  test("rejects mismatched ?device= before upgrading without displacing the active socket", async () => {
    const { started, recorder, base } = await standalone(SERIAL);
    try {
      const active = await openBrowserClient(
        `ws://${base}/ws/microphone?token=${TOKEN}&label=owner`,
      );
      const injector = recorder.injectors.get(SERIAL);
      await waitFor(() => injector.status().stream === "streaming", "the call to open");

      // Mismatched ?device= on /ws/microphone returns 409 device_mismatch before upgrading.
      const mismatchedWs = await fetch(
        `http://${base}/ws/microphone?token=${TOKEN}&device=emulator-5556`,
      );
      expect(mismatchedWs.status).toBe(409);
      expect(await mismatchedWs.json()).toEqual({
        ok: false,
        code: "device_mismatch",
        error: "selected device is not active",
      });

      // Mismatched ?device= on HTTP microphone routes also returns 409 device_mismatch.
      const mismatchedDel = await fetch(
        `http://${base}/api/microphone/audio?token=${TOKEN}&device=emulator-5556`,
        { method: "DELETE" },
      );
      expect(mismatchedDel.status).toBe(409);
      expect(await mismatchedDel.json()).toEqual({
        ok: false,
        code: "device_mismatch",
        error: "selected device is not active",
      });

      // Original socket keeps ownership and continues delivering audio to emulator-5554.
      expect(active.messages.some((m) => m.type === "mic-stopped")).toBe(false);
      recorder.packets.length = 0;
      active.socket.send(encodeMicPcmFrame(constantPcm(60, 1_400), 44_100));
      await waitFor(() => recorder.heard(700), "owner PCM after mismatched target");
      expect(injector.status().source).toMatchObject({ kind: "stream", label: "owner" });

      // Matching ?device= still upgrades normally and replaces the prior socket.
      const matching = await openBrowserClient(
        `ws://${base}/ws/microphone?token=${TOKEN}&device=${SERIAL}&label=replacement`,
      );
      expect(await active.closed).toEqual({ code: 1000, reason: "replaced" });
      expect(matching.messages[0]).toMatchObject({
        type: "mic-status",
        microphone: { serial: SERIAL, source: { kind: "stream", label: "replacement" } },
      });
    } finally {
      await started.stop();
    }
  });
});

import { afterAll, beforeAll, expect, test } from "bun:test";
import { createServer } from "node:http";
import { type AddressInfo } from "node:net";

import { type AndroidMicrophoneRead } from "../android-microphone";
import { type BrowserMicrophoneEnd, startBrowserMicrophoneSession } from "../browser-microphone";
import { createFakeBrowser, quantum } from "./browser-microphone-fakes";

/**
 * The real capture session against serve-emu's real `/ws/microphone`: its router, its `ws`
 * adapter, its jitter buffer, and its injector. Only the browser's microphone and the emulator's
 * `injectAudio` call are fake. The socket is a real WebSocket on a local port.
 */
const SERIAL = "emulator-5554";
const TOKEN = "microphone-integration-token";
/** 44.1 kHz mono 16-bit audio in one 20 ms packet of the emulator call. */
const PACKET_BYTES = 1764;

// Loaded through variables, so this package's type check compiles neither serve-emu nor `ws`.
const EMU_SRC = "../../../../serve-emu/packages/serve-emu/src";
const WS_PACKAGE = "ws";
type MicStatus = { stream: string; source: { kind: string; sampleRate?: number; label?: string } };
type Injector = {
  status(): MicStatus;
  play(pcm: Buffer, options: { label: string }): MicStatus;
};
type WsSocket = { terminate(): void };
const { createRouter, fromWsMicSocket } = (await import(`${EMU_SRC}/middleware.ts`)) as {
  createRouter: (
    options: object,
    dependencies: object,
  ) => {
    attachMicrophoneWebSocket(socket: unknown, options: { request: Request }): Promise<void>;
  };
  fromWsMicSocket: (socket: unknown) => unknown;
};
const { MicInjector, MicInjectors } = (await import(`${EMU_SRC}/mic-injector.ts`)) as {
  MicInjector: new (serial: string, dependencies: object) => Injector;
  MicInjectors: new (options: {
    create: (serial: string) => Injector;
    readBootId: (serial: string) => string | null;
  }) => {
    get(serial: string): Injector;
    disposeAll(): Promise<void>;
  };
};
const { WebSocketServer } = (await import(WS_PACKAGE)) as {
  WebSocketServer: new (options: { noServer: true }) => {
    clients: Set<WsSocket>;
    on(event: "connection", listener: (socket: WsSocket, incoming: Incoming) => void): void;
    emit(event: "connection", socket: WsSocket, incoming: Incoming): void;
    handleUpgrade(
      incoming: Incoming,
      socket: unknown,
      head: unknown,
      done: (socket: WsSocket) => void,
    ): void;
    close(): void;
  };
};
type Incoming = { url?: string; headers: Record<string, string | string[] | undefined> };

/** Every packet that reached the fake `injectAudio` call, and how often the call opened or ended. */
const packets: Buffer[] = [];
let callsOpened = 0;
let callsEnded = 0;
const injectors = new MicInjectors({
  create: (serial) =>
    new MicInjector(serial, {
      isRecording: async () => true,
      openStream: async () => {
        callsOpened++;
        return {
          done: new Promise<void>(() => {}),
          write: async (audio: Buffer) => {
            packets.push(Buffer.from(audio));
          },
          end: async () => {
            callsEnded++;
          },
        };
      },
      log: () => {},
    }),
  readBootId: () => null,
});
const devices = [{ serial: SERIAL, state: "device" }];
const router = createRouter(
  { sessionToken: TOKEN },
  {
    micInjectors: injectors,
    listDevices: async () => devices,
    listAllDevices: async () => devices,
    createApp: async () => {
      throw new Error("the microphone must not start a video session");
    },
  },
);

const wss = new WebSocketServer({ noServer: true });
wss.on("connection", (socket, incoming) => {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (typeof value === "string") headers.set(name, value);
  }
  void router.attachMicrophoneWebSocket(fromWsMicSocket(socket), {
    request: new Request(`http://127.0.0.1${incoming.url}`, { headers }),
  });
});
const http = createServer();
http.on("upgrade", (incoming, socket, head) =>
  wss.handleUpgrade(incoming, socket, head, (ws) => wss.emit("connection", ws, incoming)),
);
let baseUrl = "";

beforeAll(async () => {
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const client of wss.clients) client.terminate();
  wss.close();
  http.closeAllConnections();
  if (http.listening) await new Promise((resolve) => http.close(resolve));
  await injectors.disposeAll();
});

/** Real sockets and the injector's 20 ms pace need real time, so this waits on a deadline. */
async function waitFor(condition: () => boolean, label: string) {
  const deadline = performance.now() + 5_000;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A capture session with a fake microphone and a real WebSocket. */
function capture(token = TOKEN) {
  const browser = createFakeBrowser();
  const events = {
    streaming: 0,
    statuses: [] as AndroidMicrophoneRead[],
    errors: [] as string[],
    ends: [] as BrowserMicrophoneEnd[],
  };
  const session = startBrowserMicrophoneSession({
    baseUrl,
    device: SERIAL,
    token,
    label: "browser",
    environment: { ...browser.environment, WebSocket: WebSocket as never },
    onStreaming: () => events.streaming++,
    onStatus: (read) => events.statuses.push(read),
    onError: (message) => events.errors.push(message),
    onEnd: (end) => events.ends.push(end),
  });
  return { browser, events, session };
}

/** True when every sample of the packet has the value. */
const holds = (packet: Buffer, value: number) => {
  for (let offset = 0; offset < packet.length; offset += 2) {
    if (packet.readInt16LE(offset) !== value) return false;
  }
  return true;
};

/**
 * Feeds the worklet a constant level in real time, as a 48 kHz microphone does: 960 samples
 * for each 20 ms. Returns a function that stops the feed.
 */
function feed(browser: ReturnType<typeof createFakeBrowser>, level: number): () => void {
  const [worklet] = browser.context.workletNodes;
  let pending = 0;
  const timer = setInterval(() => {
    pending += 960;
    for (; pending >= 128; pending -= 128) worklet!.process(quantum(level, level));
  }, 20);
  return () => clearInterval(timer);
}

test("browser audio reaches the emulator call, and a stop leaves the call open", async () => {
  const { browser, events, session } = capture();
  await waitFor(() => events.streaming === 1, "the socket to open");
  expect(browser.context.sampleRate).toBe(48_000);

  // The backend names the stream with the context's rate and the label.
  await waitFor(() => events.statuses.length > 0, "the first status");
  expect(events.statuses[0]!.status.source).toEqual({
    kind: "stream",
    label: "browser",
    sampleRate: 48_000,
    bufferedMs: 0,
    droppedMs: 0,
  });
  const injector = injectors.get(SERIAL);
  await waitFor(() => injector.status().stream === "streaming", "the call to open");

  // 800 of 32,767 at 48 kHz. The backend resamples it to 44.1 kHz and halves it for QEMU.
  const stopFeed = feed(browser, 800 / 32_767);
  try {
    await waitFor(() => packets.some((packet) => holds(packet, 400)), "the audio on the call");
  } finally {
    stopFeed();
  }
  expect(packets.every((packet) => packet.length === PACKET_BYTES)).toBe(true);
  expect(injector.status().source).toMatchObject({ kind: "stream", sampleRate: 48_000 });
  expect(events.errors).toEqual([]);

  session.stop();
  expect(events.ends).toEqual([{ reason: "stopped", error: null }]);
  expect(browser.stream.tracks[0]!.stopped).toBe(true);
  expect(browser.context.state).toBe("closed");

  // The microphone goes back to silence, and the one call stays open and keeps its pace.
  await waitFor(() => injector.status().source.kind === "silence", "the stream to end");
  const sent = packets.length;
  await waitFor(() => packets.length >= sent + 3, "silence on the open call");
  expect(packets.slice(sent + 1).every((packet) => holds(packet, 0))).toBe(true);
  expect(injector.status().stream).toBe("streaming");
  expect(callsOpened).toBe(1);
  expect(callsEnded).toBe(0);
}, 10_000);

test("an audio file that takes the microphone ends the capture as replaced", async () => {
  const { browser, events } = capture();
  await waitFor(() => events.streaming === 1, "the socket to open");
  await waitFor(() => events.statuses.length > 0, "the first status");

  injectors.get(SERIAL).play(Buffer.alloc(44_100 * 2), { label: "clip.wav" });
  await waitFor(() => events.ends.length === 1, "the end");
  expect(events.ends).toEqual([
    { reason: "replaced", error: "Browser microphone stopped because another source took over." },
  ]);
  expect(browser.stream.tracks[0]!.stopped).toBe(true);
  expect(browser.context.state).toBe("closed");
  expect(injectors.get(SERIAL).status().source).toMatchObject({ kind: "audio", label: "clip.wav" });
  expect(callsEnded).toBe(0);
}, 10_000);

test("a socket with a wrong token gets no microphone", async () => {
  injectors.get(SERIAL).play(Buffer.alloc(44_100 * 2), { label: "existing.wav" });
  const { browser, events } = capture("wrong-token");
  await waitFor(() => events.ends.length === 1, "the end");
  expect(events.ends[0]!.reason).toBe("failed");
  expect(events.statuses).toEqual([]);
  expect(browser.stream.tracks[0]!.stopped).toBe(true);
  // The existing audio file still owns the microphone.
  expect(injectors.get(SERIAL).status().source).toMatchObject({
    kind: "audio",
    label: "existing.wav",
  });
}, 10_000);

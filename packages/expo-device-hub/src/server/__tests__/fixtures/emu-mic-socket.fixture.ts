import { afterAll, expect, mock, test } from "bun:test";
import { createServer } from "node:http";
import { type AddressInfo } from "node:net";
import { WebSocketServer } from "ws";

/**
 * The Hub's real `/vendor/serve-emu/ws/microphone` route, `ws` wiring as in the CLI, and
 * serve-emu's real router and `ws` adapter. Only the device list and the emulator's
 * `injectAudio` call are fake.
 */
const singleDevice = process.env.HUB_TEST_MODE === "single-device";
const SERIAL = "emulator-5554";
const OTHER = "emulator-5556";
const TOKEN = "emu-mic-socket-token";
const ROUTE = "/vendor/serve-emu/ws/microphone";

// Loaded through a variable, so the Hub's type check does not compile serve-emu's sources.
const EMU_SRC = "../../../../../serve-emu/packages/serve-emu/src";
type Injector = {
  status(): { stream: string; source: { kind: string; sampleRate?: number } };
};
const middleware = (await import(`${EMU_SRC}/middleware.ts`)) as Record<string, unknown> & {
  createRouter: (options: object, dependencies: object) => unknown;
};
const { MicInjector, MicInjectors } = (await import(`${EMU_SRC}/mic-injector.ts`)) as {
  MicInjector: new (serial: string, dependencies: object) => Injector;
  MicInjectors: new (create: (serial: string) => Injector) => {
    get(serial: string): Injector;
    disposeAll(): Promise<void>;
  };
};

/** Every packet that reached a fake `injectAudio` call. */
const packets: Buffer[] = [];
const injectors = new MicInjectors(
  (serial) =>
    new MicInjector(serial, {
      isRecording: async () => true,
      openStream: async () => ({
        done: new Promise<void>(() => {}),
        write: async (audio: Buffer) => {
          packets.push(Buffer.from(audio));
        },
        end: async () => {},
      }),
      log: () => {},
    }),
);
const devices = [
  { serial: SERIAL, state: "device" },
  { serial: OTHER, state: "device" },
];
const started: string[] = [];

mock.module("../../../../vendor/serve-emu/dist/middleware.js", () => ({
  ...middleware,
  createRouter: (options: object) =>
    middleware.createRouter(options, {
      micInjectors: injectors,
      listDevices: async () => devices,
      listAllDevices: async () => devices,
      createApp: async ({ serial }: { serial: string }) => {
        started.push(serial);
        throw new Error("the microphone must not start a video session");
      },
    }),
}));
mock.module("../../../../vendor/serve-sim/dist/middleware.js", () => ({
  simMiddleware: () => Object.assign(async () => new Response("sim"), { dispose: async () => {} }),
}));
// Use this checkout's source; no package build or native action is needed.
const androidUtils = await import("../../../../../@expo/hub-android-utils/src/index");
const appleUtils = await import("../../../../../@expo/hub-apple-utils/src/index");
mock.module("@expo/hub-android-utils", () => androidUtils);
mock.module("@expo/hub-apple-utils", () => appleUtils);
mock.module("../../device-list-websocket", () => ({
  deviceListWebSocketHandler() {},
  refreshDeviceList() {},
}));
process.env.EXPO_DEVICE_HUB_BASE_PATH = "";
process.env.EXPO_DEVICE_HUB_SESSION_TOKEN = TOKEN;
if (singleDevice) {
  process.env.EXPO_DEVICE_HUB_PLATFORM = "android";
  process.env.EXPO_DEVICE_HUB_SINGLE_DEVICE = SERIAL;
}
const server = await import("../../index");

const handler = server.webSocketHandlers[ROUTE as keyof typeof server.webSocketHandlers] as (
  socket: unknown,
  request: Request,
) => void;
const wss = new WebSocketServer({ noServer: true });
wss.on("connection", (socket, incoming) => {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (typeof value === "string") headers.set(name, value);
  }
  handler(socket, new Request(`http://127.0.0.1${incoming.url}`, { headers }));
});
const http = createServer();
http.on("upgrade", (incoming, socket, head) =>
  wss.handleUpgrade(incoming, socket, head, (ws) => wss.emit("connection", ws, incoming)),
);
await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
const port = (http.address() as AddressInfo).port;

afterAll(async () => {
  for (const client of wss.clients) client.terminate();
  wss.close();
  http.closeAllConnections();
  await new Promise((resolve) => http.close(resolve));
  await injectors.disposeAll();
});

type Client = {
  socket: WebSocket;
  messages: Array<Record<string, unknown>>;
  closed: Promise<{ code: number; reason: string }>;
};

function connect(query: string, protocols: string[] = [`serve-emu.token.${TOKEN}`]): Client {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${ROUTE}${query}`, protocols);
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
  return { socket, messages, closed };
}

async function waitFor(condition: () => boolean, label: string) {
  const deadline = performance.now() + 3_000;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await Bun.sleep(5);
  }
}

/** A frame of `ms` of a constant sample value: a uint32 LE rate, then mono 16-bit LE PCM. */
function frame(ms: number, value: number, sampleRate = 44_100): Uint8Array {
  const samples = Math.round((sampleRate * ms) / 1_000);
  const bytes = Buffer.alloc(4 + samples * 2);
  bytes.writeUInt32LE(sampleRate, 0);
  for (let index = 0; index < samples; index++) bytes.writeInt16LE(value, 4 + index * 2);
  return new Uint8Array(bytes);
}

const heard = (value: number) =>
  packets.some((packet) => {
    for (let offset = 0; offset < packet.length; offset += 2) {
      if (packet.readInt16LE(offset) !== value) return false;
    }
    return true;
  });

test("a binary PCM frame reaches the emulator without a video session", async () => {
  const client = connect(`?device=${SERIAL}&sampleRate=48000&label=hub`);
  await waitFor(() => client.messages.length > 0, "the first status");
  expect(client.messages[0]).toMatchObject({
    type: "mic-status",
    microphone: { serial: SERIAL, source: { kind: "stream", label: "hub", sampleRate: 48_000 } },
  });
  const injector = injectors.get(SERIAL);
  await waitFor(() => injector.status().stream === "streaming", "the call to open");
  client.socket.send(frame(60, 800));
  // Halved for QEMU (LLP 0026, Android).
  await waitFor(() => heard(400), "the PCM on the call");
  expect(started).toEqual([]);

  client.socket.send(JSON.stringify({ type: "stop" }));
  expect(await client.closed).toEqual({ code: 1000, reason: "stopped" });
  expect(injector.status().source).toEqual({ kind: "silence" });
});

test("a socket without the token closes with 1008", async () => {
  const client = connect(`?device=${SERIAL}`, ["serve-emu.token.wrong"]);
  expect(await client.closed).toEqual({ code: 1008, reason: "Unauthorized" });
  expect(client.messages).toEqual([]);
});

if (singleDevice) {
  test("a socket for another device is refused in a single-device session", async () => {
    const client = connect(`?device=${OTHER}`);
    // The Hub closes the socket before serve-emu sees it, as it does for the video socket.
    await client.closed;
    expect(client.messages).toEqual([]);
    expect(injectors.get(OTHER).status().stream).toBe("idle");
  });

  test("a socket without a device gets the session's device", async () => {
    const client = connect("");
    await waitFor(() => client.messages.length > 0, "the first status");
    expect(client.messages[0]).toMatchObject({ microphone: { serial: SERIAL } });
    client.socket.close();
    await client.closed;
  });
} else {
  test("a socket can pick any connected emulator", async () => {
    const client = connect(`?device=${OTHER}`);
    await waitFor(() => client.messages.length > 0, "the first status");
    expect(client.messages[0]).toMatchObject({ microphone: { serial: OTHER } });
    client.socket.close();
    await client.closed;
  });
}

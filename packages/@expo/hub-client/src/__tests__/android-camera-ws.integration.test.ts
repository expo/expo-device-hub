import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";

import {
  AndroidCameraChannel,
  type AndroidCameraChannelClose,
  MAX_CAMERA_WS_FRAME_BYTES,
} from "../android-camera-socket";
import { type BrowserCameraEnd, startBrowserCameraSession } from "../browser-camera";
import { cameraStatus, createFakeBrowser } from "./browser-camera-fakes";

/**
 * The real channel and session against a real WebSocket server on a local port. The server is
 * a small model of serve-emu's `/ws/camera` contract (LLP 0008), because serve-emu has no camera
 * socket yet. Only the browser's camera and canvas are fake; the timers are real.
 */
const TOKEN = "camera-integration-token";
const MOUNT = "/base/vendor/serve-emu";

type Socket = Bun.ServerWebSocket<{ id: number }>;

class ContractServer {
  readonly sockets = new Set<Socket>();
  owner: Socket | null = null;
  source = "placeholder";
  inUse: boolean | null = false;
  physicalRotation: 0 | 1 | 2 | 3 | null = 1;
  /** When set, the next `start` detach reload fails (LLP 0008, reload queue). */
  failNextStartDetach = false;
  readonly frames: { at: number; bytes: number }[] = [];
  readonly texts: string[] = [];
  readonly upgrades: { protocol: string | null; device: string | null }[] = [];

  camera() {
    return {
      serial: "emulator-5554",
      supported: true,
      launchArgs: [],
      ...cameraStatus({
        source: this.source as never,
        inUse: this.inUse,
        physicalRotation: this.physicalRotation,
        activeCameras: this.inUse ? [{ cameraId: "10", facing: "back" }] : [],
        streaming: this.owner !== null && this.frames.length > 0,
      }),
    };
  }

  statusTo(socket: Socket) {
    socket.send(
      JSON.stringify({
        type: "camera-status",
        camera: this.camera(),
        owner: socket === this.owner,
      }),
    );
  }

  broadcast() {
    for (const socket of this.sockets) this.statusTo(socket);
  }

  evict(reason: "replaced" | "stopped" | "shutdown") {
    const previous = this.owner;
    this.owner = null;
    previous?.send(JSON.stringify({ type: "camera-stopped", reason }));
  }

  setInUse(inUse: boolean | null) {
    this.inUse = inUse;
    this.broadcast();
  }

  dispose() {
    this.evict("shutdown");
    for (const socket of this.sockets) socket.close(1001, "shutdown");
  }

  reset() {
    for (const socket of this.sockets) socket.close(1000, "reset");
    this.sockets.clear();
    this.owner = null;
    this.source = "placeholder";
    this.inUse = false;
    this.physicalRotation = 1;
    this.failNextStartDetach = false;
    this.frames.length = 0;
    this.texts.length = 0;
    this.upgrades.length = 0;
  }

  message(socket: Socket, data: string | Buffer) {
    if (typeof data !== "string") {
      const bytes = new Uint8Array(data);
      if (bytes.length > 2 * 1024 * 1024) return socket.close(1009, "message too large");
      if (socket !== this.owner || this.source !== "browser") {
        return socket.send(
          JSON.stringify({ type: "error", error: "not owner", code: "not-owner" }),
        );
      }
      const complete =
        bytes.length >= 4 &&
        bytes[0] === 0xff &&
        bytes[1] === 0xd8 &&
        bytes[bytes.length - 2] === 0xff &&
        bytes[bytes.length - 1] === 0xd9;
      if (!complete) {
        return socket.send(
          JSON.stringify({ type: "error", error: "bad frame", code: "bad-frame" }),
        );
      }
      this.frames.push({ at: performance.now(), bytes: bytes.length });
      return;
    }
    this.texts.push(data);
    const message = JSON.parse(data) as { type: string; source?: { kind: string } };
    if (message.type === "start") {
      if (this.owner === socket) return this.statusTo(socket);
      const detaches = this.source !== "placeholder" && this.source !== "browser";
      if (detaches && this.failNextStartDetach) {
        // The detach reload to `placeholder` failed: the requester gets `reload-failed`, the
        // emulator keeps its picture, and nobody owns the feed.
        this.failNextStartDetach = false;
        socket.send(
          JSON.stringify({ type: "error", error: "reload failed", code: "reload-failed" }),
        );
        return this.broadcast();
      }
      this.evict("replaced");
      this.owner = socket;
      this.source = "browser";
      return this.broadcast();
    }
    if (message.type === "stop") {
      if (this.owner !== socket) this.evict("stopped");
      this.owner = null;
      this.source = "placeholder";
      return this.broadcast();
    }
    if (message.type === "select-source" && message.source) {
      this.evict(message.source.kind === "placeholder" ? "stopped" : "replaced");
      this.source = message.source.kind;
      return this.broadcast();
    }
    socket.send(JSON.stringify({ type: "error", error: "bad message", code: "bad-message" }));
  }
}

const contract = new ContractServer();
let nextId = 1;
let server: ReturnType<typeof Bun.serve<{ id: number }>>;
let baseUrl = "";

beforeAll(() => {
  server = Bun.serve<{ id: number }>({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, bun) {
      const url = new URL(request.url);
      if (url.pathname !== `${MOUNT}/ws/camera`) return new Response("not found", { status: 404 });
      const offered = (request.headers.get("sec-websocket-protocol") ?? "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);
      const protocol = offered.find((value) => value === `serve-emu.token.${TOKEN}`) ?? null;
      contract.upgrades.push({ protocol, device: url.searchParams.get("device") });
      if (!protocol) return new Response("Unauthorized", { status: 401 });
      const upgraded = bun.upgrade(request, {
        data: { id: nextId++ },
        headers: { "Sec-WebSocket-Protocol": protocol },
      });
      return upgraded ? undefined : new Response("upgrade failed", { status: 400 });
    },
    websocket: {
      maxPayloadLength: 4 * 1024 * 1024,
      open(socket) {
        contract.sockets.add(socket);
        contract.statusTo(socket);
      },
      message(socket, data) {
        contract.message(socket, data);
      },
      close(socket) {
        contract.sockets.delete(socket);
        if (contract.owner === socket) {
          contract.owner = null;
          contract.source = "placeholder";
          contract.broadcast();
        }
      },
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}${MOUNT}`;
});

afterEach(() => contract.reset());
afterAll(() => {
  void server.stop(true);
});

async function waitFor(check: () => boolean, timeoutMs = 3000) {
  const started = performance.now();
  while (!check()) {
    if (performance.now() - started > timeoutMs) throw new Error("timed out");
    await Bun.sleep(5);
  }
}

function openChannel(token = TOKEN) {
  const closes: AndroidCameraChannelClose[] = [];
  const statuses: { source: string; owner: boolean }[] = [];
  const channel = new AndroidCameraChannel({
    baseUrl,
    device: "emulator-5554",
    token,
    imageUrl: (facing) => `img:${facing}`,
  });
  channel.subscribe({
    status: (read, owner) => statuses.push({ source: read.status.source, owner }),
    closed: (close) => closes.push(close),
  });
  return { channel, closes, statuses };
}

function startSession(channel: AndroidCameraChannel) {
  const browser = createFakeBrowser();
  // Real timers: only the camera, the video, and the canvas are fake.
  delete browser.environment.now;
  delete browser.environment.setTimeout;
  delete browser.environment.clearTimeout;
  const ends: BrowserCameraEnd[] = [];
  const states: string[] = [];
  const session = startBrowserCameraSession({
    channel,
    environment: browser.environment,
    onEnd: (end) => ends.push(end),
    onState: (state) => states.push(state),
  });
  return { session, browser, ends, states };
}

test("the token goes as a subprotocol, and the socket attaches without claiming the feed", async () => {
  const { channel, statuses } = openChannel();
  await waitFor(() => channel.attached);
  expect(contract.upgrades).toEqual([
    { protocol: `serve-emu.token.${TOKEN}`, device: "emulator-5554" },
  ]);
  expect(statuses).toEqual([{ source: "placeholder", owner: false }]);
  expect(contract.owner).toBeNull();
  channel.close();
});

test("a refused upgrade closes the channel before it attaches", async () => {
  const { channel, closes } = openChannel("wrong");
  await waitFor(() => channel.closed);
  expect(closes[0]?.attached).toBe(false);
});

test("frames flow at no more than 15 per second, only while an app has a camera open", async () => {
  const { channel } = openChannel();
  const run = startSession(channel);
  await waitFor(() => run.states.includes("waiting"));
  expect(contract.source).toBe("browser");
  // inUse is false: no encode, so nothing reaches the server.
  await Bun.sleep(400);
  expect(contract.frames).toHaveLength(0);
  expect(run.browser.canvases[0]!.encodes).toHaveLength(0);

  contract.setInUse(true);
  await waitFor(() => contract.frames.length > 0);
  const first = contract.frames[0]!.at;
  await Bun.sleep(1000);
  const firstWindow = contract.frames.filter((frame) => frame.at - first < 1000);
  expect(firstWindow.length).toBeLessThanOrEqual(16);
  // A low floor: a loaded CI runner can delay real timers, and the rate bounds below still catch bursts.
  expect(firstWindow.length).toBeGreaterThanOrEqual(5);
  // Check average interval and rolling 500 ms windows instead of single-gap jitter so CI load
  // does not cause false flakes while still catching unthrottled bursts.
  const spanMs = firstWindow.at(-1)!.at - firstWindow[0]!.at;
  expect(spanMs / (firstWindow.length - 1)).toBeGreaterThanOrEqual(55);
  for (const start of firstWindow) {
    const inHalfSecond = firstWindow.filter(
      (frame) => frame.at >= start.at && frame.at - start.at < 500,
    ).length;
    expect(inHalfSecond).toBeLessThanOrEqual(9);
  }

  contract.setInUse(false);
  await waitFor(() => run.states.at(-1) === "waiting");
  await Bun.sleep(50);
  const paused = contract.frames.length;
  await Bun.sleep(400);
  expect(contract.frames.length).toBe(paused);

  contract.setInUse(true);
  await waitFor(() => contract.frames.length > paused);
  run.session.stop();
  await waitFor(() => contract.source === "placeholder");
  expect(contract.texts).toEqual(['{"type":"start"}', '{"type":"stop"}']);
  expect(run.ends).toEqual([{ reason: "stopped", error: null }]);
  channel.close();
});

test("an unknown inUse after false resumes the frames", async () => {
  const { channel } = openChannel();
  const run = startSession(channel);
  await waitFor(() => run.states.includes("waiting"));
  contract.setInUse(true);
  await waitFor(() => contract.frames.length > 0);

  contract.setInUse(false);
  await waitFor(() => run.states.at(-1) === "waiting");
  await Bun.sleep(50);
  const paused = contract.frames.length;
  await Bun.sleep(300);
  expect(contract.frames.length).toBe(paused);

  // `inUse: null` (unknown) encodes, as the backend applies such frames.
  contract.setInUse(null);
  await waitFor(() => contract.frames.length > paused);
  expect(run.states.at(-1)).toBe("streaming");
  run.session.stop();
  await waitFor(() => contract.source === "placeholder");
  expect(run.ends).toEqual([{ reason: "stopped", error: null }]);
  channel.close();
});

test("a failed start detach reload ends the session without a stop, and the next start streams", async () => {
  contract.source = "image";
  contract.inUse = true;
  contract.failNextStartDetach = true;
  const { channel, statuses } = openChannel();
  const errors: string[] = [];
  channel.subscribe({ error: (code) => errors.push(code) });
  const run = startSession(channel);
  // Far less than the 10 s owner timeout: the refusal ends the session at once.
  await waitFor(() => run.ends.length > 0, 2000);
  expect(run.ends).toEqual([
    { reason: "failed", error: "The emulator refused the camera change." },
  ]);
  expect(errors).toEqual(["reload-failed"]);
  expect(run.browser.track.stops).toBe(1);
  await waitFor(() => statuses.length >= 2);
  await Bun.sleep(100);
  expect(contract.texts).toEqual(['{"type":"start"}']);
  expect(contract.owner).toBeNull();
  expect(contract.source).toBe("image");
  expect(channel.awaitingStopRelease).toBe(false);
  expect(channel.pendingStart).toBe(false);

  const retry = startSession(channel);
  await waitFor(() => contract.frames.length > 0);
  expect(contract.texts).toEqual(['{"type":"start"}', '{"type":"start"}']);
  expect(retry.states.at(-1)).toBe("streaming");
  retry.session.stop();
  await waitFor(() => contract.source === "placeholder");
  expect(contract.texts.at(-1)).toBe('{"type":"stop"}');
  channel.close();
});

test("another tab's start replaces this feed, and the socket stays open for status", async () => {
  contract.inUse = true;
  const first = openChannel();
  const run = startSession(first.channel);
  await waitFor(() => contract.frames.length > 0);

  const second = openChannel();
  await waitFor(() => second.channel.attached);
  second.channel.start();
  await waitFor(() => run.ends.length > 0);
  expect(run.ends[0]?.reason).toBe("replaced");
  expect(run.browser.track.stops).toBe(1);
  await waitFor(() => first.statuses.at(-1)?.owner === false && first.statuses.length > 2);
  expect(first.channel.closed).toBe(false);
  expect(contract.owner).not.toBeNull();
  // The replaced page sent no stop, so the new owner keeps the feed.
  expect(contract.texts).toEqual(['{"type":"start"}', '{"type":"start"}']);
  first.channel.close();
  second.channel.close();
});

test("a select-source from another socket ends the feed as stopped for the placeholder", async () => {
  contract.inUse = true;
  const first = openChannel();
  const run = startSession(first.channel);
  await waitFor(() => contract.frames.length > 0);
  const other = openChannel();
  await waitFor(() => other.channel.attached);
  other.channel.selectSource({ kind: "placeholder" });
  await waitFor(() => run.ends.length > 0);
  expect(run.ends[0]?.reason).toBe("stopped");
  expect(contract.source).toBe("placeholder");
  first.channel.close();
  other.channel.close();
});

test("disposal sends shutdown, then the server closes every socket with 1001", async () => {
  contract.inUse = true;
  const { channel, closes } = openChannel();
  const run = startSession(channel);
  await waitFor(() => contract.frames.length > 0);
  contract.dispose();
  await waitFor(() => channel.closed);
  expect(run.ends[0]?.reason).toBe("shutdown");
  // Bun 1.3.14's client reports a server close with 1001 as 1000, so check only that it closed.
  expect(closes).toHaveLength(1);
  expect(closes[0]?.attached).toBe(true);
});

test("a server that drops the socket ends the feed with a connection message", async () => {
  contract.inUse = true;
  const { channel } = openChannel();
  const run = startSession(channel);
  await waitFor(() => contract.frames.length > 0);
  for (const socket of contract.sockets) socket.terminate();
  await waitFor(() => run.ends.length > 0);
  expect(run.ends[0]?.reason).toBe("failed");
  expect(run.browser.track.stops).toBe(1);
});

test("the server refuses a frame that is not a complete JPEG and the socket stays open", async () => {
  const { channel } = openChannel();
  const errors: string[] = [];
  channel.subscribe({ error: (code) => errors.push(code) });
  await waitFor(() => channel.attached);
  channel.start();
  await waitFor(() => channel.owner);
  expect(channel.sendFrame(new Uint8Array([0xff, 0xd8, 0x00, 0x00]))).toBe("sent");
  await waitFor(() => errors.length > 0);
  expect(errors).toEqual(["bad-frame"]);
  expect(channel.closed).toBe(false);
  channel.close();
});

test("sends an exact 2 MiB JPEG frame and drops a 2 MiB + 1 byte frame without closing the socket", async () => {
  const { channel } = openChannel();
  await waitFor(() => channel.attached);
  channel.start();
  await waitFor(() => channel.owner);

  const atLimit = new Uint8Array(MAX_CAMERA_WS_FRAME_BYTES);
  atLimit[0] = 0xff;
  atLimit[1] = 0xd8;
  atLimit[atLimit.length - 2] = 0xff;
  atLimit[atLimit.length - 1] = 0xd9;

  const overLimit = new Uint8Array(MAX_CAMERA_WS_FRAME_BYTES + 1);
  overLimit[0] = 0xff;
  overLimit[1] = 0xd8;
  overLimit[overLimit.length - 2] = 0xff;
  overLimit[overLimit.length - 1] = 0xd9;

  expect(channel.sendFrame(overLimit)).toBe("oversize");
  expect(channel.sendFrame(atLimit)).toBe("sent");
  await waitFor(() => contract.frames.length === 1);
  expect(contract.frames[0]?.bytes).toBe(MAX_CAMERA_WS_FRAME_BYTES);
  expect(channel.closed).toBe(false);
  channel.close();
});

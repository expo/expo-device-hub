import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { useAndroidDeviceClient } from "../useAndroidDevice";
import { DeviceScreen } from "../DeviceScreen";
import { STREAM_RECONNECT_GRACE_MS } from "../stream-reconnect";
import type { DeviceClient, DeviceStreamSourceStatus } from "../types";

class Peer extends EventTarget {
  static instances: Peer[] = [];
  closed = false;
  iceGatheringState = "complete";
  connectionState = "connected";
  localDescription: RTCSessionDescriptionInit | null = null;
  ontrack: ((event: { streams: object[]; track: object }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;

  constructor() {
    super();
    Peer.instances.push(this);
  }

  addTransceiver() {
    return {};
  }
  async createOffer() {
    return { type: "offer" as const, sdp: "offer" };
  }
  async setLocalDescription(description: RTCSessionDescriptionInit) {
    this.localDescription = description;
  }
  async setRemoteDescription() {}
  close() {
    if (video?.srcObject) frameVisibleAtClose.push(retainedFrame()?.style.visibility === "visible");
    this.closed = true;
  }
  deliverTrack() {
    this.ontrack?.({ streams: [new browser.MediaStream()], track: {} });
  }
}

class ControlSocket {
  static instances: ControlSocket[] = [];
  static OPEN = 1;
  readyState = 1;
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;

  constructor(
    readonly url: string,
    readonly protocols?: string[],
  ) {
    ControlSocket.instances.push(this);
  }
  sent: string[] = [];
  send(message: string) {
    this.sent.push(message);
  }
  close() {}
}

const source = (sessionGeneration: number): DeviceStreamSourceStatus & { ok: true } => ({
  ok: true,
  mode: sessionGeneration === 1 ? "scrcpy" : "grpc-screenshot",
  grpcImageMode: "mmap",
  encoder: "software",
  encoderName: null,
  availableEncoders: ["software"],
  inputSource: "scrcpy",
  availableInputSources: ["scrcpy", "grpc"],
  availableModes: ["scrcpy", "grpc-screenshot"],
  sessionGeneration,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

let browser: Window;
let root: Root;
let client: DeviceClient;
let video: HTMLVideoElement;
let container: HTMLDivElement;
let savedFrames: number;
let frameVisibleAtClose: boolean[];
let metadata: ReturnType<typeof deferred<Response>>;
let replacement: ReturnType<typeof deferred<Response>>;
let authoritative: ReturnType<typeof source>;
let offers: number;
let answerSdp: string;
type Timer = { callback: () => void; delay: number };
const intervals = new Map<number, Timer>();
const timeouts = new Map<number, Timer>();
const restoreGlobals: (() => void)[] = [];

function installGlobal(name: string, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  restoreGlobals.push(() => {
    if (previous) Object.defineProperty(globalThis, name, previous);
    else Reflect.deleteProperty(globalThis, name);
  });
}

beforeEach(() => {
  browser = new Window();
  installGlobal("window", browser);
  installGlobal("document", browser.document);
  installGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  installGlobal("RTCPeerConnection", Peer);
  installGlobal("RTCRtpReceiver", { getCapabilities: () => null });
  installGlobal("WebSocket", ControlSocket);
  Peer.instances = [];
  ControlSocket.instances = [];
  metadata = deferred<Response>();
  replacement = deferred<Response>();
  authoritative = source(1);
  offers = 0;
  answerSdp = "answer";
  savedFrames = 0;
  frameVisibleAtClose = [];
  intervals.clear();
  timeouts.clear();
  let timerId = 0;
  installGlobal("setInterval", (callback: () => void, delay: number) => {
    intervals.set(++timerId, { callback, delay });
    return timerId;
  });
  installGlobal("clearInterval", (id: number) => intervals.delete(id));
  installGlobal("setTimeout", (callback: () => void, delay: number) => {
    timeouts.set(++timerId, { callback, delay });
    return timerId;
  });
  installGlobal("clearTimeout", (id: number) => timeouts.delete(id));
  browser.setTimeout = globalThis.setTimeout as unknown as typeof browser.setTimeout;
  browser.clearTimeout = globalThis.clearTimeout as unknown as typeof browser.clearTimeout;
  let initialSourceRead = true;
  installGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api") {
      return Response.json({
        stream: {
          transport: "webrtc",
          codec: "h264",
          iceServers: [],
          iceTransportPolicy: "all",
        },
      });
    }
    if (path === "/api/stream-mode") {
      if (init?.method === "PUT") {
        return replacement.promise;
      }
      if (initialSourceRead) {
        initialSourceRead = false;
        return metadata.promise;
      }
      return Response.json(authoritative);
    }
    if (path === "/webrtc/offer") {
      offers++;
      return Response.json({ type: "answer", sdp: answerSdp });
    }
    return Response.json({});
  });
  container = document.createElement("div");
  root = createRoot(container);
  Object.defineProperty(browser.HTMLCanvasElement.prototype, "getContext", {
    value: () => ({
      drawImage: () => {
        savedFrames++;
      },
    }),
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  await browser.happyDOM.close();
  for (const restore of restoreGlobals.splice(0).reverse()) restore();
});

let renderedAudioTracks: (MediaStreamTrack | null)[] = [];

function Harness({
  device = "emulator-5554",
  enabled = true,
  token = null,
  streamMode = "webrtc",
}: {
  device?: string;
  enabled?: boolean;
  token?: string | null;
  streamMode?: "webrtc" | "mjpeg";
} = {}) {
  client = useAndroidDeviceClient({
    baseUrl: "http://device.test",
    device,
    enabled,
    token,
    streamMode,
  });
  renderedAudioTracks.push(client.audioTrack ?? null);
  return <DeviceScreen client={client} />;
}

async function mount(token: string | null = null) {
  await act(async () => root.render(<Harness token={token} />));
  expect(offers).toBe(1);
  video = container.querySelector("video")!;
  Object.defineProperties(video, {
    videoWidth: { value: 1080 },
    videoHeight: { value: 1920 },
    readyState: { value: 2, configurable: true },
    play: { value: async () => {} },
  });
  await act(async () => {
    metadata.resolve(Response.json(authoritative));
    ControlSocket.instances[0].onopen?.();
    Peer.instances[0].deliverTrack();
  });
  await paintFrame();
  expect(client.status).toBe("streaming");
  // Initial source metadata must not replace the already connecting peer.
  expect(offers).toBe(1);
  expect(Peer.instances).toHaveLength(1);
}

function retainedFrame() {
  return container.querySelector("canvas");
}

async function paintFrame() {
  await act(async () => video.dispatchEvent(new window.Event("loadeddata")));
}

test("Android input callbacks and held gestures cannot cross a device handoff", async () => {
  await mount();
  const oldClient = client;
  const oldSocket = ControlSocket.instances[0];
  const surface = container.querySelector('[role="application"]') as HTMLDivElement;
  Object.defineProperty(surface, "getBoundingClientRect", {
    value: () => ({ left: 0, top: 0, width: 100, height: 200 }),
  });
  Object.assign(surface, { setPointerCapture() {}, releasePointerCapture() {} });
  const frames = new Map<number, FrameRequestCallback>();
  installGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(1, callback);
    return 1;
  });
  installGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  const pointer = (type: string, x: number) =>
    new window.PointerEvent(type, {
      bubbles: true,
      pointerId: 1,
      pointerType: "mouse",
      button: 0,
      clientX: x,
      clientY: 20,
    });
  await act(async () => surface.dispatchEvent(pointer("pointerdown", 10)));
  await act(async () => surface.dispatchEvent(pointer("pointermove", 20)));
  expect(frames.size).toBe(1);
  await act(async () => root.render(<Harness device="emulator-5556" />));
  const replacementSocket = ControlSocket.instances.at(-1)!;
  expect(replacementSocket).not.toBe(oldSocket);
  expect(
    oldSocket.sent
      .map((message) => JSON.parse(message))
      .filter((message) => message.type === "touch")
      .map((message) => message.action),
  ).toEqual(["down", "up"]);
  await act(async () => replacementSocket.onopen?.());
  expect(frames.size).toBe(0);
  await act(async () => {
    oldClient.sendTouch({ phase: "move", x: 0.5, y: 0.5 });
    oldClient.sendKey({ phase: "down", code: "KeyA", key: "a", repeat: false });
    surface.dispatchEvent(pointer("pointermove", 30));
    surface.dispatchEvent(pointer("pointerup", 30));
  });
  expect(
    replacementSocket.sent
      .map((message) => JSON.parse(message))
      .filter((message) => message.type !== "reset-video"),
  ).toEqual([]);
  await act(async () => surface.dispatchEvent(pointer("pointerdown", 40)));
  expect(
    replacementSocket.sent
      .map((message) => JSON.parse(message))
      .some((message) => message.type === "touch"),
  ).toBe(true);
});

test("retired Android input callbacks stay retired when returning to the same device", async () => {
  await mount();
  const firstClient = client;
  await act(async () => root.render(<Harness device="emulator-5556" />));
  await act(async () => ControlSocket.instances.at(-1)!.onopen?.());
  await act(async () => root.render(<Harness device="emulator-5554" />));
  const returnedSocket = ControlSocket.instances.at(-1)!;
  await act(async () => returnedSocket.onopen?.());
  const inputMessages = () =>
    returnedSocket.sent
      .map((message) => JSON.parse(message))
      .filter((message) => message.type !== "reset-video");
  await act(async () => {
    firstClient.sendTouch({ phase: "begin", x: 0.5, y: 0.5 });
    expect(firstClient.sendKey({ phase: "down", code: "KeyA", key: "a", repeat: false })).toBe(
      false,
    );
  });
  expect(inputMessages()).toEqual([]);
  await act(async () => client.sendTouch({ phase: "begin", x: 0.2, y: 0.3 }));
  expect(inputMessages()).toHaveLength(1);
});

test("an input-only outage keeps healthy Android WebRTC video visible beyond reconnect grace", async () => {
  await mount();
  const peer = Peer.instances[0];
  const stream = video.srcObject;
  await act(async () => ControlSocket.instances[0].onclose?.({ code: 1006 }));
  await act(async () => {
    Object.defineProperty(video, "paused", { value: false });
    video.currentTime = 1;
    video.dispatchEvent(new window.Event("timeupdate"));
  });
  const grace = [...timeouts].findLast(([, timer]) => timer.delay === STREAM_RECONNECT_GRACE_MS);
  if (grace) {
    timeouts.delete(grace[0]);
    await act(async () => grace[1].callback());
  }
  expect(client.status).toBe("streaming");
  expect(client.error).toBeNull();
  const inputError = "WebRTC input disconnected. Retrying...";
  expect(client.inputError).toBe(inputError);
  expect(container.querySelector('[role="status"]')).toBeNull();
  expect(container.textContent).toBe("");
  expect(video.srcObject).toBe(stream);
  expect(peer.closed).toBe(false);

  const retry = [...timeouts].find(([, timer]) => timer.delay === 500)!;
  timeouts.delete(retry[0]);
  await act(async () => retry[1].callback());
  await act(async () => ControlSocket.instances.at(-1)!.onopen?.());
  expect(client.status).toBe("streaming");
  expect(client.inputError).toBeNull();
  expect(container.querySelector('[role="status"]')).toBeNull();
  expect(Peer.instances).toHaveLength(1);
});

test("Android device audio never reaches a render that has left the WebRTC transport", async () => {
  answerSdp = [
    "v=0",
    "m=video 9 UDP/TLS/RTP/SAVPF 102",
    "a=ssrc:1111 cname:v",
    "a=sendonly",
    "m=audio 9 UDP/TLS/RTP/SAVPF 111",
    "a=ssrc:2222 cname:a",
    "a=sendonly",
    "",
  ].join("\r\n");
  await mount();
  const audio = {
    kind: "audio",
    muted: false,
    readyState: "live",
    addEventListener() {},
    removeEventListener() {},
  };
  await act(async () =>
    Peer.instances[0].ontrack?.({ streams: [new browser.MediaStream()], track: audio }),
  );
  expect(client.audioTrack).toBe(audio as unknown as MediaStreamTrack);

  renderedAudioTracks = [];
  await act(async () => root.render(<Harness streamMode="mjpeg" />));
  // The first render after the switch must already drop the track, before the
  // WebRTC hook clears its own state in an effect.
  expect(renderedAudioTracks.length).toBeGreaterThan(0);
  expect(renderedAudioTracks.every((track) => track === null)).toBe(true);
});

test("a peer failure still hides interrupted Android video after reconnect grace", async () => {
  await mount();
  const peer = Peer.instances[0];
  peer.connectionState = "failed";
  await act(async () => peer.onconnectionstatechange?.());
  expect(peer.closed).toBe(true);
  expect(client.status).toBe("reconnecting");
  // Settings polls share this delay; the grace timer is the most recent one.
  const grace = [...timeouts].findLast(([, timer]) => timer.delay === STREAM_RECONNECT_GRACE_MS)!;
  expect(grace).toBeDefined();
  timeouts.delete(grace[0]);
  await act(async () => grace[1].callback());
  expect(client.status).toBe("error");
  expect(client.error).not.toBeNull();
});
for (const returnToOriginalToken of [false, true]) {
  test(`retired token-A Android callbacks cannot reach ${returnToOriginalToken ? "replacement A" : "token B"} socket`, async () => {
    await mount("token-A");
    const oldClient = client;
    const oldSocket = ControlSocket.instances.at(-1)!;
    await act(async () => root.render(<Harness token="token-B" />));
    await act(async () => ControlSocket.instances.at(-1)!.onopen?.());
    if (returnToOriginalToken) {
      await act(async () => root.render(<Harness token="token-A" />));
      await act(async () => ControlSocket.instances.at(-1)!.onopen?.());
    }
    const replacementSocket = ControlSocket.instances.at(-1)!;
    expect(replacementSocket).not.toBe(oldSocket);
    expect(replacementSocket.protocols).toEqual([
      `serve-emu.token.${returnToOriginalToken ? "token-A" : "token-B"}`,
    ]);
    const before = replacementSocket.sent.length;
    await act(async () => {
      oldClient.sendTouch({ phase: "begin", x: 0.2, y: 0.3 });
      oldClient.sendKey({ phase: "down", code: "KeyA", key: "a", repeat: false });
    });
    const stale = replacementSocket.sent.slice(before).map((s) => JSON.parse(s));
    expect(stale).toEqual([]);
    await act(async () => client.sendTouch({ phase: "begin", x: 0.4, y: 0.5 }));
    expect(replacementSocket.sent.length).toBe(before + 1);
  });
}

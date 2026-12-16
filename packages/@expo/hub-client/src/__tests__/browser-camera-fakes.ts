import { type AndroidCameraRead } from "../android-camera";
import {
  type AndroidCameraChannelListener,
  type AndroidCameraStoppedReason,
  type CameraFrameSend,
} from "../android-camera-socket";
import { type BrowserCameraChannel, type BrowserCameraEnvironment } from "../browser-camera";
import { type DeviceCameraStatus } from "../types";

/** Fakes of the browser objects and the channel that a camera session uses. They record what it does. */

type Listener = (event?: unknown) => void;

class Emitter {
  readonly listeners = new Map<string, Set<Listener>>();

  addEventListener(type: string, listener: Listener) {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, (set = new Set()));
    set.add(listener);
  }

  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener();
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

export class FakeTrack extends Emitter {
  readonly label = "Test camera";
  readyState = "live";
  stops = 0;

  stop() {
    this.stops++;
    this.readyState = "ended";
  }
}

export class FakeStream {
  constructor(readonly tracks: FakeTrack[] = [new FakeTrack()]) {}

  getTracks() {
    return this.tracks;
  }
}

export class FakeVideo {
  playsInline = false;
  muted = false;
  srcObject: unknown = null;
  readyState = 4;
  videoWidth = 1280;
  videoHeight = 960;
  playing = false;
  plays = 0;
  pauses = 0;
  playImpl: () => Promise<void> = async () => {};

  play() {
    this.plays++;
    return this.playImpl().then(() => {
      this.playing = true;
    });
  }

  pause() {
    this.pauses++;
    this.playing = false;
  }
}

export interface DrawCall {
  source: [number, number, number, number];
  target: [number, number, number, number];
}

export class FakeContext {
  fillStyle: unknown = null;
  readonly draws: DrawCall[] = [];
  readonly fills: [number, number, number, number][] = [];

  fillRect(x: number, y: number, width: number, height: number) {
    this.fills.push([x, y, width, height]);
  }

  drawImage(
    _image: unknown,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ) {
    this.draws.push({ source: [sx, sy, sw, sh], target: [dx, dy, dw, dh] });
  }
}

/** A complete minimal JPEG: SOI, then EOI. */
export const FAKE_JPEG = new Uint8Array([0xff, 0xd8, 0x00, 0x00, 0xff, 0xd9]);

export class FakeCanvas {
  readonly context = new FakeContext();
  widthWrites = 0;
  #width = 300;
  height = 150;
  encodes: { type: string; quality: number }[] = [];
  /** When set, each encode waits until `finishEncode()`. */
  holdEncodes = false;
  readonly heldEncodes: (() => void)[] = [];
  encodeResult: () => Uint8Array | null = () => FAKE_JPEG;
  contextAvailable = true;

  get width() {
    return this.#width;
  }

  set width(value: number) {
    this.widthWrites++;
    this.#width = value;
  }

  getContext() {
    return this.contextAvailable ? this.context : null;
  }

  toBlob(callback: (blob: Blob | null) => void, type: string, quality: number) {
    this.encodes.push({ type, quality });
    const complete = () => {
      const bytes = this.encodeResult();
      callback(bytes ? ({ arrayBuffer: async () => bytes.slice().buffer } as Blob) : null);
    };
    if (this.holdEncodes) this.heldEncodes.push(complete);
    else complete();
  }

  finishEncode() {
    this.heldEncodes.shift()?.();
  }
}

/** Timers that run only when the test moves the clock. */
export class ManualClock {
  now = 0;
  #next = 1;
  readonly timers = new Map<number, { at: number; callback: () => void }>();

  setTimeout = (callback: () => void, ms: number) => {
    const id = this.#next++;
    this.timers.set(id, { at: this.now + Math.max(0, ms), callback });
    return id;
  };

  clearTimeout = (handle: unknown) => {
    this.timers.delete(handle as number);
  };

  /** Moves the clock and runs each due timer in order, letting promises settle between them. */
  async advance(ms: number) {
    const end = this.now + ms;
    for (;;) {
      await settle();
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= end)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.now = Math.max(this.now, due[1].at);
      due[1].callback();
    }
    this.now = end;
    await settle();
  }

  pending(): number {
    return this.timers.size;
  }
}

/** Lets queued promise callbacks run. */
export async function settle() {
  for (let index = 0; index < 10; index++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let index = 0; index < 10; index++) await Promise.resolve();
}

export function cameraStatus(overrides: Partial<DeviceCameraStatus> = {}): DeviceCameraStatus {
  return {
    wiredAtLaunch: false,
    feeds: [],
    mode: "environment",
    liveSupported: true,
    emulatorRestartRequired: false,
    source: "browser",
    webcamId: null,
    streaming: false,
    inUse: true,
    activeCameras: [{ cameraId: "10", facing: "back" }],
    physicalRotation: 1,
    ...overrides,
  };
}

export function cameraRead(overrides: Partial<DeviceCameraStatus> = {}): AndroidCameraRead {
  return { supported: true, olderServer: false, status: cameraStatus(overrides) };
}

/** A channel that records what the session sends. Tests push backend messages. */
export class FakeChannel implements BrowserCameraChannel {
  attached = true;
  closed = false;
  pendingStart = false;
  awaitingStopRelease = false;
  lastStatus: AndroidCameraRead | null = null;
  bufferedAmount = 0;
  sendResult: CameraFrameSend | null = null;
  readonly sent: string[] = [];
  readonly frames: Uint8Array[] = [];
  readonly listeners = new Set<AndroidCameraChannelListener>();

  subscribe(listener: AndroidCameraChannelListener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  start() {
    if (!this.attached || this.awaitingStopRelease) {
      this.pendingStart = true;
      return;
    }
    this.sent.push("start");
  }

  cancelPendingStart(): boolean {
    if (!this.pendingStart) return false;
    this.pendingStart = false;
    return true;
  }

  stop() {
    this.pendingStart = false;
    this.sent.push("stop");
  }

  busy() {
    return this.bufferedAmount > 512 * 1024;
  }

  sendFrame(jpeg: Uint8Array): CameraFrameSend {
    if (this.sendResult) return this.sendResult;
    if (this.closed) return "closed";
    if (this.busy()) return "busy";
    this.frames.push(jpeg);
    return "sent";
  }

  status(read: AndroidCameraRead, owner: boolean) {
    this.lastStatus = read;
    for (const listener of [...this.listeners]) listener.status?.(read, owner);
  }

  stopped(reason: AndroidCameraStoppedReason) {
    for (const listener of [...this.listeners]) listener.stopped?.(reason);
  }

  error(code: string, message = `error ${code}`) {
    for (const listener of [...this.listeners]) listener.error?.(code, message);
  }

  close(code = 1006, refusal: { code: string; message: string } | null = null) {
    this.closed = true;
    for (const listener of [...this.listeners]) {
      listener.closed?.({ code, reason: "", attached: this.attached, refusal });
    }
    this.listeners.clear();
  }
}

export interface FakeBrowser {
  environment: Partial<BrowserCameraEnvironment>;
  clock: ManualClock;
  stream: FakeStream;
  track: FakeTrack;
  videos: FakeVideo[];
  canvases: FakeCanvas[];
  constraints: unknown[];
  /** Replace to make `getUserMedia` fail or wait. */
  getUserMedia: (constraints: unknown) => Promise<FakeStream>;
  pagehide: Emitter;
  parent: { messages: unknown[]; postMessage(message: unknown, origin: string): void } | null;
  storage: Map<string, string>;
  policy: { allowsFeature?(feature: string): boolean } | undefined;
}

export function createFakeBrowser(
  options: { framed?: boolean; secure?: boolean; withMedia?: boolean } = {},
): FakeBrowser {
  const clock = new ManualClock();
  const track = new FakeTrack();
  const stream = new FakeStream([track]);
  const pagehide = new Emitter();
  const storage = new Map<string, string>();
  const browser: FakeBrowser = {
    environment: {},
    clock,
    stream,
    track,
    videos: [],
    canvases: [],
    constraints: [],
    getUserMedia: async () => stream,
    pagehide,
    parent: null,
    storage,
    policy: undefined,
  };
  const view: Record<string, unknown> = {
    sessionStorage: {
      setItem: (key: string, value: string) => storage.set(key, value),
    },
    addEventListener: (type: string, listener: Listener) =>
      pagehide.addEventListener(type, listener),
    removeEventListener: (type: string, listener: Listener) =>
      pagehide.removeEventListener(type, listener),
  };
  if (options.framed) {
    browser.parent = {
      messages: [],
      postMessage(message) {
        this.messages.push(message);
      },
    };
    view.parent = browser.parent;
  } else {
    view.parent = view;
  }
  browser.environment = {
    window: view as unknown as BrowserCameraEnvironment["window"],
    document: {
      get permissionsPolicy() {
        return browser.policy;
      },
      createElement: ((tag: string) => {
        if (tag === "video") {
          const video = new FakeVideo();
          browser.videos.push(video);
          return video;
        }
        const canvas = new FakeCanvas();
        browser.canvases.push(canvas);
        return canvas;
      }) as unknown as NonNullable<BrowserCameraEnvironment["document"]>["createElement"],
    },
    navigator:
      options.withMedia === false
        ? { mediaDevices: {} }
        : {
            mediaDevices: {
              getUserMedia: (constraints: unknown) => {
                browser.constraints.push(constraints);
                return browser.getUserMedia(constraints);
              },
            } as never,
          },
    isSecureContext: options.secure !== false,
    now: () => clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  };
  return browser;
}

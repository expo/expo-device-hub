import { apiUrl } from "./android-api-url";
import { type AndroidCameraRead, parseAndroidCameraObject } from "./android-camera";
import { type SessionToken, sessionTokenProtocols } from "./session-token";
import { type DeviceCameraFacing, type DeviceCameraSourceSpec } from "./types";

/**
 * The client of serve-emu's `/ws/camera` socket (LLP 0008, "Live camera socket").
 *
 * One socket is both the status channel and, after `start`, the browser feed. A new socket
 * does not claim the feed, so a page can keep one open only for status.
 */

/** The largest frame that serve-emu takes. A larger message closes the socket with 1009. */
export const MAX_CAMERA_WS_FRAME_BYTES = 2 * 1024 * 1024;
/** @ref LLP 0008#text-messages-client-to-server — a larger text message closes the socket with 1009 */
export const MAX_CAMERA_WS_TEXT_BYTES = 4096;
/** @ref LLP 0008#binary-messages-client-to-server — the hop holds about one frame at most */
export const CAMERA_MAX_BUFFERED_BYTES = 512 * 1024;
const MAX_EARLY_MESSAGES = 32;
const START_MESSAGE = JSON.stringify({ type: "start" });
const TEXT_ENCODER = new TextEncoder();

export type AndroidCameraStoppedReason = "replaced" | "stopped" | "shutdown";

export type AndroidCameraErrorCode =
  | "bad-message"
  | "bad-frame"
  | "not-owner"
  | "live-unsupported"
  | "emulator-restart-required"
  | "no-image"
  | "no-video"
  | "unknown-webcam"
  | "reload-failed"
  | "forbidden-origin"
  | "device-unavailable"
  | "not-emulator"
  | "unavailable";

const ERROR_CODES: ReadonlySet<string> = new Set<AndroidCameraErrorCode>([
  "bad-message",
  "bad-frame",
  "not-owner",
  "live-unsupported",
  "emulator-restart-required",
  "no-image",
  "no-video",
  "unknown-webcam",
  "reload-failed",
  "forbidden-origin",
  "device-unavailable",
  "not-emulator",
  "unavailable",
]);

/** A message for the user for each error code. The backend's text is for logs; a client acts on `code`. */
const ERROR_MESSAGES: Record<AndroidCameraErrorCode, string> = {
  "bad-message": "The device refused a camera request.",
  "bad-frame": "The device refused a camera frame.",
  "not-owner": "Another source has the camera feed.",
  "live-unsupported":
    "This emulator version cannot change its camera source while it runs. Update the Android Emulator to 36.6.11 or later.",
  "emulator-restart-required":
    "Restart the emulator to use live camera sources. The emulator did not start with live camera support.",
  "no-image": "No camera image is set. Upload an image first.",
  "no-video": "No camera video is set. Upload a video first.",
  "unknown-webcam": "That webcam is not available on the host.",
  "reload-failed": "The emulator refused the camera change.",
  "forbidden-origin": "This page cannot control the device camera.",
  "device-unavailable": "The device is not available.",
  "not-emulator": "The camera feed needs an Android emulator.",
  unavailable: "The camera is not available.",
};

export function androidCameraErrorCodeMessage(code: string, fallback: string): string {
  return ERROR_CODES.has(code) ? ERROR_MESSAGES[code as AndroidCameraErrorCode] : fallback;
}

/** `ws:` or `wss:` URL of `/ws/camera`. The Hub serves it at `${EMU_PREFIX}/ws/camera`. */
export function androidCameraWsUrlFor(baseUrl: string, device: string | null): string {
  const url = new URL(apiUrl(baseUrl, "/ws/camera"));
  url.protocol = url.protocol === "https:" || url.protocol === "wss:" ? "wss:" : "ws:";
  // The router routes the socket to this device; omitted → the selected or only device.
  if (device) url.searchParams.set("device", device);
  return url.toString();
}

export type AndroidCameraWsMessage =
  | { type: "camera-status"; camera: unknown; owner: boolean }
  | { type: "camera-stopped"; reason: AndroidCameraStoppedReason }
  | { type: "error"; error: string; code: string };

/** One server-to-client text message, or null for anything else. */
export function parseAndroidCameraWsMessage(data: unknown): AndroidCameraWsMessage | null {
  if (typeof data !== "string") return null;
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const message = value as Record<string, unknown>;
  switch (message.type) {
    case "camera-status":
      if (typeof message.owner !== "boolean") return null;
      if (!message.camera || typeof message.camera !== "object" || Array.isArray(message.camera)) {
        return null;
      }
      return { type: "camera-status", camera: message.camera, owner: message.owner };
    case "camera-stopped":
      if (
        message.reason !== "replaced" &&
        message.reason !== "stopped" &&
        message.reason !== "shutdown"
      ) {
        return null;
      }
      return { type: "camera-stopped", reason: message.reason };
    case "error":
      return {
        type: "error",
        error: typeof message.error === "string" ? message.error : "",
        code: typeof message.code === "string" ? message.code : "",
      };
    default:
      return null;
  }
}

/** The parts of a browser `WebSocket` that the channel uses. Tests replace it. */
export interface CameraSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  binaryType: string;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: any) => void): void;
}

export type CameraSocketConstructor = new (url: string, protocols?: string[]) => CameraSocket;

export interface AndroidCameraChannelClose {
  code: number;
  reason: string;
  /** True when the socket got its first `camera-status`. */
  attached: boolean;
  /** The `error` that came before a refusal, if any. */
  refusal: { code: string; message: string } | null;
}

export interface AndroidCameraChannelListener {
  status?(read: AndroidCameraRead, owner: boolean): void;
  stopped?(reason: AndroidCameraStoppedReason): void;
  /** `message` is for the user. */
  error?(code: string, message: string): void;
  closed?(close: AndroidCameraChannelClose): void;
}

export interface AndroidCameraChannelOptions {
  baseUrl: string;
  device: string | null;
  token?: SessionToken;
  imageUrl: (facing: DeviceCameraFacing, digest: string | null) => string;
  WebSocket?: CameraSocketConstructor;
}

/**
 * The result of one frame send. `busy`: skipped due to backpressure or pending attach.
 * `oversize`: frame exceeds `MAX_CAMERA_WS_FRAME_BYTES`. `closed`: the socket is gone.
 */
export type CameraFrameSend = "sent" | "busy" | "oversize" | "closed";

const SOCKET_OPEN = 1;

/** Errors that end an in-flight `start` without ownership and without `camera-stopped`. */
const START_REFUSAL_ERROR_CODES: ReadonlySet<string> = new Set<AndroidCameraErrorCode>([
  "live-unsupported",
  "emulator-restart-required",
  "device-unavailable",
  "not-emulator",
  "unavailable",
  // @ref LLP 0008#reload-queue — a `start` detach reload to `placeholder` can fail with
  // `reload-failed` before ownership is granted, so no `camera-status(owner: true)` follows
  "reload-failed",
  // A `start` the server cannot parse gets `bad-message` and grants no ownership.
  "bad-message",
]);

const PERMANENT_START_REFUSAL_ERROR_CODES: ReadonlySet<string> = new Set<AndroidCameraErrorCode>([
  "live-unsupported",
  "emulator-restart-required",
  "not-emulator",
]);

type AwaitingStopRelease = "from-owner" | "from-in-flight-start" | null;

export class AndroidCameraChannel {
  readonly #socket: CameraSocket;
  readonly #imageUrl: AndroidCameraChannelOptions["imageUrl"];
  readonly #listeners = new Set<AndroidCameraChannelListener>();
  /** Text sent before the first `camera-status`. The contract asks a client to wait for it. */
  readonly #early: string[] = [];
  #attached = false;
  #owner = false;
  #startInFlight = false;
  #awaitingStopRelease: AwaitingStopRelease = null;
  #pendingStartAfterStop = false;
  #closed = false;
  #refusal: { code: string; message: string } | null = null;
  #lastStatus: AndroidCameraRead | null = null;

  constructor(options: AndroidCameraChannelOptions) {
    const Socket =
      options.WebSocket ??
      ((globalThis as { WebSocket?: CameraSocketConstructor })
        .WebSocket as CameraSocketConstructor);
    this.#imageUrl = options.imageUrl;
    this.#socket = new Socket(
      androidCameraWsUrlFor(options.baseUrl, options.device),
      sessionTokenProtocols("android", options.token),
    );
    this.#socket.binaryType = "arraybuffer";
    this.#socket.addEventListener("message", (event: { data: unknown }) =>
      this.#onMessage(event.data),
    );
    this.#socket.addEventListener("close", (event: { code?: number; reason?: string }) =>
      this.#onClose(event.code ?? 1006, event.reason ?? ""),
    );
    // A browser fires `close` after `error`. A socket that never opens fires both.
    this.#socket.addEventListener("error", () => {});
  }

  /** True after the first `camera-status`, until the socket closes. */
  get attached(): boolean {
    return this.#attached && !this.#closed;
  }

  get owner(): boolean {
    return this.#owner && !this.#closed;
  }

  /** True while a `start` has not yet gone on the wire (queued pre-attach or held for stop). */
  get pendingStart(): boolean {
    return !this.#closed && (this.#pendingStartAfterStop || this.#early.includes(START_MESSAGE));
  }

  /** True after `stop()` went on the wire while owning or starting the feed, until the backend releases it. */
  get awaitingStopRelease(): boolean {
    return this.#awaitingStopRelease !== null;
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** The last status the socket received, or null before the first. */
  get lastStatus(): AndroidCameraRead | null {
    return this.#lastStatus;
  }

  subscribe(listener: AndroidCameraChannelListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Claim the feed for this socket. The source becomes `browser`. */
  start(): void {
    if (this.#closed) return;
    if (this.#awaitingStopRelease !== null) {
      this.#pendingStartAfterStop = true;
      return;
    }
    this.#sendText({ type: "start" });
  }

  /**
   * Cancels an unsent `start` before it goes on the wire (queued before attach or held while
   * waiting for a previous `stop` to release ownership). Returns true when one was removed.
   */
  cancelPendingStart(): boolean {
    let removed = false;
    if (this.#pendingStartAfterStop) {
      this.#pendingStartAfterStop = false;
      removed = true;
    }
    if (this.#removeEarlyStart()) {
      removed = true;
    }
    return removed;
  }

  /** Disable: the source becomes the placeholder. */
  stop(): void {
    if (this.#closed) return;
    const hadOwner = this.#owner;
    const hadStartInFlight = this.#startInFlight;
    this.#removeEarlyStart();
    this.#pendingStartAfterStop = false;
    if (this.#sendText({ type: "stop" })) {
      if (hadOwner) {
        this.#awaitingStopRelease = "from-owner";
        this.#startInFlight = false;
      } else if (hadStartInFlight) {
        this.#awaitingStopRelease = "from-in-flight-start";
        this.#startInFlight = false;
      }
    }
  }

  selectSource(source: DeviceCameraSourceSpec): void {
    this.#pendingStartAfterStop = false;
    this.#sendText({ type: "select-source", source });
  }

  /** True while the browser still holds more than the contract allows for this socket. */
  busy(): boolean {
    return this.#socket.bufferedAmount > CAMERA_MAX_BUFFERED_BYTES;
  }

  /** Sends one complete JPEG. A frame is skipped, never queued, while the socket is busy. */
  sendFrame(jpeg: Uint8Array): CameraFrameSend {
    if (this.#closed || this.#socket.readyState !== SOCKET_OPEN) return "closed";
    if (!this.#attached) return "busy";
    if (jpeg.byteLength > MAX_CAMERA_WS_FRAME_BYTES) return "oversize";
    if (this.busy()) return "busy";
    try {
      this.#socket.send(jpeg);
      return "sent";
    } catch {
      return "closed";
    }
  }

  close(): void {
    if (this.#closed) return;
    try {
      this.#socket.close(1000, "closed");
    } catch {
      // The socket is already closed.
    }
    this.#onClose(1000, "closed");
  }

  #sendText(message: object): boolean {
    if (this.#closed) return false;
    const text = JSON.stringify(message);
    if (TEXT_ENCODER.encode(text).byteLength > MAX_CAMERA_WS_TEXT_BYTES) return false;
    if (!this.#attached) {
      if (this.#early.length < MAX_EARLY_MESSAGES) {
        this.#early.push(text);
      }
      return false;
    }
    if (this.#socket.readyState !== SOCKET_OPEN) return false;
    try {
      this.#socket.send(text);
      if (text === START_MESSAGE) this.#startInFlight = true;
      return true;
    } catch {
      // The close event follows.
      return false;
    }
  }

  #removeEarlyStart(): boolean {
    let removed = false;
    for (let index = this.#early.length - 1; index >= 0; index--) {
      if (this.#early[index] === START_MESSAGE) {
        this.#early.splice(index, 1);
        removed = true;
      }
    }
    return removed;
  }

  #releaseStopAndDispatchStart(allowStart: boolean): void {
    if (this.#awaitingStopRelease === null) return;
    this.#awaitingStopRelease = null;
    if (!this.#pendingStartAfterStop) return;
    this.#pendingStartAfterStop = false;
    if (allowStart) {
      this.#sendText({ type: "start" });
    }
  }

  #onMessage(data: unknown): void {
    if (this.#closed) return;
    const message = parseAndroidCameraWsMessage(data);
    if (!message) return;
    if (message.type === "camera-status") {
      const read = parseAndroidCameraObject(message.camera, this.#imageUrl);
      if (!read) return;
      const first = !this.#attached;
      this.#attached = true;
      this.#owner = message.owner;
      this.#lastStatus = read;
      if (message.owner) {
        this.#startInFlight = false;
      }
      if (this.#awaitingStopRelease === "from-in-flight-start") {
        if (message.owner) {
          this.#awaitingStopRelease = "from-owner";
        }
      } else if (this.#awaitingStopRelease === "from-owner" && !message.owner) {
        this.#releaseStopAndDispatchStart(true);
      }
      if (first) this.#flushEarly();
      for (const listener of [...this.#listeners]) listener.status?.(read, message.owner);
      return;
    }
    if (message.type === "camera-stopped") {
      this.#owner = false;
      this.#startInFlight = false;
      this.#releaseStopAndDispatchStart(message.reason !== "shutdown");
      for (const listener of [...this.#listeners]) listener.stopped?.(message.reason);
      return;
    }
    if (START_REFUSAL_ERROR_CODES.has(message.code)) {
      // A refusal never releases "from-owner": that stop still waits for `camera-stopped` or
      // `camera-status(owner: false)`. An owned socket's refusal (for example a live
      // `reload-failed`) is forwarded below and keeps `#owner`.
      this.#startInFlight = false;
      if (this.#awaitingStopRelease === "from-in-flight-start") {
        const isPermanent = PERMANENT_START_REFUSAL_ERROR_CODES.has(message.code);
        this.#releaseStopAndDispatchStart(!isPermanent);
        if (!isPermanent) return;
      }
    }
    const text = androidCameraErrorCodeMessage(
      message.code,
      message.error || "The camera request failed.",
    );
    if (!this.#attached) this.#refusal = { code: message.code, message: text };
    for (const listener of [...this.#listeners]) listener.error?.(message.code, text);
  }

  #flushEarly(): void {
    for (const text of this.#early.splice(0)) {
      if (this.#socket.readyState !== SOCKET_OPEN) return;
      try {
        this.#socket.send(text);
        if (text === START_MESSAGE) this.#startInFlight = true;
      } catch {
        return;
      }
    }
  }

  #onClose(code: number, reason: string): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#owner = false;
    this.#startInFlight = false;
    this.#awaitingStopRelease = null;
    this.#pendingStartAfterStop = false;
    this.#early.length = 0;
    const close = { code, reason, attached: this.#attached, refusal: this.#refusal };
    for (const listener of [...this.#listeners]) listener.closed?.(close);
    this.#listeners.clear();
  }
}

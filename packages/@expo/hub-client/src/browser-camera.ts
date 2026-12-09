import { type AndroidCameraRead } from "./android-camera";
import {
  type AndroidCameraChannelClose,
  type AndroidCameraChannelListener,
  type AndroidCameraStoppedReason,
  type CameraFrameSend,
} from "./android-camera-socket";

/**
 * Live frames from this browser's camera into both cameras of an Android emulator.
 *
 * The frames come only from `getUserMedia` in this page. The page draws each frame into one
 * reused 1280×960 canvas and encodes it once as JPEG. serve-emu writes the bytes as they are,
 * so the browser does all the image work (LLP 0030, feed engine rules 7 and 9).
 */

/** @ref LLP 0030#feed-engine-rules — frames are 4:3, 1280×960 (rules 9 and 16) */
export const CAMERA_FRAME_WIDTH = 1280;
export const CAMERA_FRAME_HEIGHT = 960;
/** @ref LLP 0030#portrait-crop — the emulator shows only this left region in portrait */
export const CAMERA_PORTRAIT_WIDTH = 720;
export const CAMERA_FPS = 15;
export const CAMERA_JPEG_QUALITY = 0.6;
/** Time for the backend to give this page the feed after `start`. */
const DEFAULT_OWNER_TIMEOUT_MS = 10_000;
/** Retries of a `video.play()` that a browser aborts while the session should stream. */
const PLAY_ABORT_RETRIES = 2;
const PLAY_ABORT_RETRY_MS = 50;

export const BROWSER_CAMERA_UNSUPPORTED = "This browser does not support camera capture.";
export const BROWSER_CAMERA_INSECURE =
  "Camera capture needs a secure page. Open this page over HTTPS or on localhost.";
export const BROWSER_CAMERA_FRAME_BLOCKED =
  "The page showing this preview blocks the camera. Allow the camera when that page asks, then start the browser camera again.";
export const BROWSER_CAMERA_REFUSED_IN_FRAME =
  "Camera access was refused. Allow the camera when the page showing this preview asks, or in this page's site settings, then start the browser camera again.";
export const BROWSER_CAMERA_REFUSED =
  "Camera access was refused. Allow the camera in this page's site settings, then start the browser camera again.";
export const BROWSER_CAMERA_NOT_FOUND =
  "No camera found on this computer. Connect a camera, or choose an image or video.";
export const BROWSER_CAMERA_BUSY =
  "The camera is busy. Close other apps that use it, then start the browser camera again.";
export const BROWSER_CAMERA_RETRY = "Could not open the camera. Start the browser camera to retry.";
export const BROWSER_CAMERA_TRACK_ENDED =
  "The browser camera stopped. Start the browser camera again to reconnect.";
export const BROWSER_CAMERA_NO_ENCODER = "Could not encode camera frames. Try another browser.";
export const BROWSER_CAMERA_ENCODE_FAILED =
  "Could not encode a camera frame. Start the browser camera to retry.";
export const BROWSER_CAMERA_CONNECTION_LOST =
  "The camera connection to the device closed. Start the browser camera again.";
export const BROWSER_CAMERA_NOT_CONNECTED =
  "The camera connection to the device is not open. Try again in a moment.";
export const SERVE_EMU_TOO_OLD =
  "This version of serve-emu has no live camera sources. Update serve-emu or Expo Device Hub.";
export const BROWSER_CAMERA_NO_ANSWER =
  "The device did not answer the camera request. Start the browser camera to retry.";

const STOPPED_MESSAGES: Record<AndroidCameraStoppedReason, string | null> = {
  replaced: "The browser camera stopped because another source or tab took the camera feed.",
  stopped: "The browser camera stopped because the camera was disabled.",
  shutdown: "The browser camera stopped because the device session ended.",
};

/** A message for the user from a `getUserMedia` or encode failure. */
export function browserCameraErrorMessage(error: unknown): string {
  const name = errorName(error);
  if (name === "NotAllowedError" || name === "SecurityError") return BROWSER_CAMERA_REFUSED;
  if (name === "NotFoundError" || name === "OverconstrainedError") return BROWSER_CAMERA_NOT_FOUND;
  if (name === "NotReadableError") return BROWSER_CAMERA_BUSY;
  return errorMessage(error) || BROWSER_CAMERA_RETRY;
}

function errorName(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const name = (error as { name?: unknown }).name;
    if (typeof name === "string") return name;
  }
  return "";
}

function errorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return "";
}

/* ---------- The browser parts that a session uses. Tests replace them. ---------- */

interface CameraTrack {
  readonly label?: string;
  readonly readyState?: string;
  stop(): void;
  addEventListener(type: "ended", listener: () => void): void;
  removeEventListener(type: "ended", listener: () => void): void;
}

interface CameraStream {
  getTracks(): CameraTrack[];
}

export interface BrowserCameraVideo {
  playsInline: boolean;
  muted: boolean;
  srcObject: unknown;
  readonly readyState: number;
  readonly videoWidth: number;
  readonly videoHeight: number;
  play(): Promise<void>;
  pause(): void;
}

export interface BrowserCameraContext {
  fillStyle: unknown;
  fillRect(x: number, y: number, width: number, height: number): void;
  drawImage(
    image: unknown,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ): void;
}

export interface BrowserCameraCanvas {
  width: number;
  height: number;
  getContext(type: "2d", options?: object): BrowserCameraContext | null;
  toBlob(callback: (blob: Blob | null) => void, type: string, quality: number): void;
}

interface CameraPolicy {
  allowsFeature?(feature: string): boolean;
}

interface CameraStorage {
  setItem(key: string, value: string): void;
}

interface CameraWindow {
  parent?: unknown;
  sessionStorage?: CameraStorage | null;
  addEventListener(type: "pagehide", listener: () => void): void;
  removeEventListener(type: "pagehide", listener: () => void): void;
}

export interface BrowserCameraEnvironment {
  window: CameraWindow | null;
  document: {
    permissionsPolicy?: CameraPolicy;
    /** The name that Chromium still uses. */
    featurePolicy?: CameraPolicy;
    createElement(tag: "video"): BrowserCameraVideo;
    createElement(tag: "canvas"): BrowserCameraCanvas;
  } | null;
  navigator: {
    mediaDevices?: {
      getUserMedia?(constraints: MediaStreamConstraints): Promise<CameraStream>;
    };
  } | null;
  /** False on a page that the browser gives no camera, such as plain HTTP on a LAN. */
  isSecureContext: boolean;
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

function defaultEnvironment(): BrowserCameraEnvironment {
  const scope = globalThis as Record<string, any>;
  return {
    window: scope.window ?? null,
    document: scope.document ?? null,
    navigator: scope.navigator ?? null,
    isSecureContext: scope.isSecureContext !== false,
    now: () => (scope.performance?.now ? scope.performance.now() : Date.now()),
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
}

/* ---------- Frame permission in an embedded preview ---------- */

// @ref LLP 0010#framed-previews — the same permission-request message as serve-sim (documented there for clipboard-read)
const FRAME_PERMISSION_REQUEST_TYPE = "serve-sim:permission-request";
export const FRAME_CAMERA_PERMISSION_REQUESTED_KEY = "serve-sim:frame-permission-requested:camera";

function isFramed(view: CameraWindow | null): view is CameraWindow {
  return !!view && !!view.parent && view.parent !== view;
}

function framePolicy(environment: BrowserCameraEnvironment): CameraPolicy | undefined {
  return environment.document?.permissionsPolicy ?? environment.document?.featurePolicy;
}

/** The frame policy rejects `getUserMedia` at once, and site settings cannot lift it. */
function framePolicyBlocks(environment: BrowserCameraEnvironment): boolean {
  if (!isFramed(environment.window)) return false;
  try {
    return framePolicy(environment)?.allowsFeature?.("camera") === false;
  } catch {
    return false;
  }
}

/** Without a policy API, a frame policy refusal looks like a site settings refusal. */
function shouldAskFrameForCamera(environment: BrowserCameraEnvironment): boolean {
  if (!isFramed(environment.window)) return false;
  const policy = framePolicy(environment);
  if (!policy || typeof policy.allowsFeature !== "function") return true;
  try {
    return !policy.allowsFeature("camera");
  } catch {
    return true;
  }
}

/** @ref LLP 0010#framed-previews — the embedding page grants frame permissions; same permission-request message as serve-sim */
function requestFrameCameraPermission(environment: BrowserCameraEnvironment): void {
  const view = environment.window;
  if (!isFramed(view)) return;
  try {
    view.sessionStorage?.setItem(FRAME_CAMERA_PERMISSION_REQUESTED_KEY, "1");
  } catch {
    // Restricted storage must not prevent the request.
  }
  try {
    // The request carries no user data, so any target origin is safe.
    (view.parent as { postMessage?(message: unknown, origin: string): void }).postMessage?.(
      { type: FRAME_PERMISSION_REQUEST_TYPE, permission: "camera" },
      "*",
    );
  } catch {
    // Ignore an unreachable parent window.
  }
}

/* ---------- Frame drawing ---------- */

/**
 * Portrait at physical rotation 0 or 2, landscape at 1 or 3. An unknown (`null`) rotation, as
 * during the `dumpsys` fallback, uses `fallbackPortrait`: the caller derives it from the display
 * aspect ratio when it knows it, else it stays portrait.
 * @ref LLP 0030#portrait-crop — unknown rotation falls back to the aspect ratio, then portrait
 */
export function cameraFrameIsPortrait(
  rotation: 0 | 1 | 2 | 3 | null,
  fallbackPortrait = true,
): boolean {
  if (rotation === null) return fallbackPortrait;
  return rotation === 0 || rotation === 2;
}

/**
 * The source rectangle of a cover crop: the largest centred region of the video with the
 * aspect ratio of the target.
 */
export function coverCrop(
  videoWidth: number,
  videoHeight: number,
  targetWidth: number,
  targetHeight: number,
): { sx: number; sy: number; sw: number; sh: number } {
  const scale = Math.max(targetWidth / videoWidth, targetHeight / videoHeight);
  const sw = targetWidth / scale;
  const sh = targetHeight / scale;
  return { sx: (videoWidth - sw) / 2, sy: (videoHeight - sh) / 2, sw, sh };
}

/**
 * Draws the current video frame into the 1280×960 canvas.
 *
 * In portrait, the emulator shows only the left 720×960 region of a frame, so the subject goes
 * there and the rest stays black. In landscape, the subject fills the frame.
 * @ref LLP 0030#portrait-crop — the browser, not the server, works around the emulator's crop
 */
export function drawCameraFrame(
  context: BrowserCameraContext,
  video: Pick<BrowserCameraVideo, "videoWidth" | "videoHeight">,
  portrait: boolean,
): void {
  const width = portrait ? CAMERA_PORTRAIT_WIDTH : CAMERA_FRAME_WIDTH;
  const { sx, sy, sw, sh } = coverCrop(
    video.videoWidth,
    video.videoHeight,
    width,
    CAMERA_FRAME_HEIGHT,
  );
  context.drawImage(video, sx, sy, sw, sh, 0, 0, width, CAMERA_FRAME_HEIGHT);
}

/* ---------- The session ---------- */

/** The parts of `AndroidCameraChannel` that a session uses. */
export interface BrowserCameraChannel {
  readonly attached: boolean;
  readonly closed: boolean;
  readonly pendingStart: boolean;
  readonly awaitingStopRelease: boolean;
  readonly lastStatus: AndroidCameraRead | null;
  subscribe(listener: AndroidCameraChannelListener): () => void;
  start(): void;
  cancelPendingStart(): boolean;
  stop(): void;
  busy(): boolean;
  sendFrame(jpeg: Uint8Array): CameraFrameSend;
}

export type BrowserCameraSessionState = "requesting" | "waiting" | "streaming";

/**
 * How a session ended.
 *
 * - `stopped`: `stop()`, a page that goes away, or a Disable on the backend.
 * - `replaced`: another source or tab took the feed.
 * - `shutdown`: the emulator or the backend stopped.
 * - `failed`: the browser gave no camera, or the camera or the socket went away.
 */
export interface BrowserCameraEnd {
  reason: AndroidCameraStoppedReason | "failed";
  /** A message for the user, or null for a stop that this page asked for. */
  error: string | null;
}

export interface BrowserCameraSessionOptions {
  channel: BrowserCameraChannel;
  onState?: (state: BrowserCameraSessionState) => void;
  /** The backend refused one frame or one reload. The feed goes on. */
  onError?: (message: string) => void;
  /** Called once, also after `stop()`. The camera is released before it runs. */
  onEnd?: (end: BrowserCameraEnd) => void;
  ownerTimeoutMs?: number;
  /**
   * Portrait or landscape while the backend does not know the physical rotation, for example from
   * the emulator display's aspect ratio. Read on each status and each frame. Default: portrait.
   */
  fallbackPortrait?: () => boolean;
  environment?: Partial<BrowserCameraEnvironment>;
}

export interface BrowserCameraSession {
  /** Ends the feed, releases the camera, and disables the feed on the backend if this page owns it. */
  stop(): void;
  /**
   * Ends the feed and releases the camera, but sends no `stop`. For a caller that replaces the
   * source itself, so the backend does not show the placeholder in between.
   */
  release(): void;
  /**
   * Cancels the session locally without sending `stop` if `start` has not yet gone on the wire.
   * Returns `true` if already ended or cancelled locally, and `false` once `start` is on the wire
   * or the session owns the feed (leaving the session alive).
   */
  cancelIfPending(): boolean;
}

/**
 * Error codes that refuse a `start` before this page owns the feed. `reload-failed` refuses a
 * `start` whose detach reload failed. After ownership, it refuses one live frame reload instead,
 * which goes to `onError`.
 */
const START_REFUSALS: ReadonlySet<string> = new Set([
  "live-unsupported",
  "emulator-restart-required",
  "bad-message",
  "unavailable",
  "forbidden-origin",
  "device-unavailable",
  "not-emulator",
  "reload-failed",
]);

/**
 * Error codes that end a live feed on the backend's side, also after this page owns it. After
 * `UNIMPLEMENTED`, the owner gets `live-unsupported` before its `camera-stopped`.
 */
const BACKEND_LIVE_FAILURES: ReadonlySet<string> = new Set([
  "live-unsupported",
  "emulator-restart-required",
]);

/** Error codes ignored while streaming (not caused by live frame delivery). */
const IGNORED_STREAMING_ERRORS: ReadonlySet<string> = new Set([
  "not-owner",
  "no-image",
  "no-video",
  "unknown-webcam",
]);

/**
 * Asks for this browser's camera and feeds it to the emulator over `channel`, which must be
 * open. It never calls back before it returns. `stop()` works at every point, also while the
 * permission prompt is open.
 */
export function startBrowserCameraSession(
  options: BrowserCameraSessionOptions,
): BrowserCameraSession {
  const environment = { ...defaultEnvironment(), ...options.environment };
  const { channel } = options;
  let ended = false;
  let stream: CameraStream | null = null;
  let video: BrowserCameraVideo | null = null;
  let unsubscribe: (() => void) | null = null;
  /** True once `start` was sent, so a stop must disable the feed. */
  let startSent = false;
  let owned = false;
  let ownerTimer: unknown = null;
  /** The encode loop runs only while this is true. */
  let running = false;
  let resumeGeneration = 0;
  let activeTickGeneration = 0;
  let tickTimer: unknown = null;
  let playRetryTimer: unknown = null;
  let playAbortRetries = 0;
  let portrait = false;
  /** The last rotation from the backend. While it is `null`, each frame reads `fallbackPortrait`. */
  let lastPhysicalRotation: 0 | 1 | 2 | 3 | null = null;
  let state: BrowserCameraSessionState | null = null;

  const fallbackPortrait = (): boolean => {
    try {
      return options.fallbackPortrait?.() ?? true;
    } catch {
      return true;
    }
  };

  const setState = (next: BrowserCameraSessionState) => {
    if (ended || state === next) return;
    state = next;
    options.onState?.(next);
  };

  const stopTracks = (media: CameraStream) => {
    for (const track of media.getTracks()) {
      track.removeEventListener("ended", onTrackEnded);
      track.stop();
    }
  };

  /**
   * `fromBackend`: the backend already took the feed away, so the page sends no `stop`. Else the
   * page disables a feed that it owns or asked for, so the app does not keep a frozen frame.
   */
  const finish = (
    reason: BrowserCameraEnd["reason"],
    error: string | null,
    fromBackend = false,
  ) => {
    if (ended) return;
    ended = true;
    running = false;
    resumeGeneration++;
    environment.clearTimeout(tickTimer);
    tickTimer = null;
    environment.clearTimeout(playRetryTimer);
    playRetryTimer = null;
    environment.clearTimeout(ownerTimer);
    ownerTimer = null;
    environment.window?.removeEventListener("pagehide", onPageHide);
    unsubscribe?.();
    unsubscribe = null;
    if (!fromBackend && !channel.closed) {
      if (owned) {
        channel.stop();
      } else if (startSent) {
        if (!channel.cancelPendingStart()) {
          channel.stop();
        }
      }
    } else if (!owned && startSent && !channel.closed) {
      channel.cancelPendingStart();
    }
    if (stream) stopTracks(stream);
    stream = null;
    if (video) {
      try {
        video.pause();
      } catch {
        // The element never played.
      }
      video.srcObject = null;
      video = null;
    }
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
      canvas = null;
    }
    context = null;
    options.onEnd?.({ reason, error });
  };
  const fail = (error: string) => finish("failed", error);

  function onTrackEnded() {
    fail(BROWSER_CAMERA_TRACK_ENDED);
  }
  function onPageHide() {
    finish("stopped", null);
  }

  /* The encode loop: one draw and one JPEG encode per frame, at most CAMERA_FPS a second. */
  let canvas: BrowserCameraCanvas | null = null;
  let context: BrowserCameraContext | null = null;

  const schedule = (startedAt: number, gen: number) => {
    if (!running || ended || gen !== resumeGeneration) return;
    const wait = Math.max(0, 1000 / CAMERA_FPS - (environment.now() - startedAt));
    tickTimer = environment.setTimeout(() => void tick(gen), wait);
  };

  const encode = (target: BrowserCameraCanvas) =>
    new Promise<Blob | null>((resolve) =>
      target.toBlob(resolve, "image/jpeg", CAMERA_JPEG_QUALITY),
    );

  const tick = async (gen: number) => {
    tickTimer = null;
    if (!running || ended || gen !== resumeGeneration || !video || !canvas || !context) return;
    activeTickGeneration = gen;
    const startedAt = environment.now();
    try {
      // The fallback can change (for example the display turns) with no new `camera-status`.
      if (lastPhysicalRotation === null)
        setPortrait(cameraFrameIsPortrait(null, fallbackPortrait()));
      // @ref LLP 0008#binary-messages-client-to-server — skip, never queue, while the socket is behind
      if (
        !channel.busy() &&
        video.readyState >= 2 &&
        video.videoWidth > 0 &&
        video.videoHeight > 0
      ) {
        drawCameraFrame(context, video, portrait);
        const blob = await encode(canvas);
        if (ended || !running || gen !== resumeGeneration) return;
        if (!blob) return fail(BROWSER_CAMERA_ENCODE_FAILED);
        const frame = new Uint8Array(await blob.arrayBuffer());
        if (ended || !running || gen !== resumeGeneration) return;
        // `"busy"` and `"oversize"` skip this frame without killing the session.
        if (channel.sendFrame(frame) === "closed") return fail(BROWSER_CAMERA_CONNECTION_LOST);
      }
    } catch (error) {
      if (ended || !running || gen !== resumeGeneration) return;
      return fail(browserCameraErrorMessage(error));
    } finally {
      if (activeTickGeneration === gen) activeTickGeneration = 0;
    }
    schedule(startedAt, gen);
  };

  const pause = () => {
    if (!running) return;
    running = false;
    resumeGeneration++;
    environment.clearTimeout(tickTimer);
    tickTimer = null;
    environment.clearTimeout(playRetryTimer);
    playRetryTimer = null;
    playAbortRetries = 0;
    try {
      video?.pause();
    } catch {
      // Nothing to pause.
    }
  };

  /**
   * A browser aborts `play()` when something interrupts it, such as a `pause()` or a new source.
   * For the active generation nothing else will call `play()` again, so retry a few times, then
   * fail rather than stay in `streaming` with no frames.
   */
  const onPlayFailure = (error: unknown, gen: number) => {
    if (ended || !running || gen !== resumeGeneration) return;
    if (errorName(error) !== "AbortError") return fail(browserCameraErrorMessage(error));
    if (playAbortRetries >= PLAY_ABORT_RETRIES) return fail(BROWSER_CAMERA_RETRY);
    playAbortRetries++;
    playRetryTimer = environment.setTimeout(() => {
      playRetryTimer = null;
      if (ended || !running || gen !== resumeGeneration) return;
      play(gen);
    }, PLAY_ABORT_RETRY_MS);
  };

  const play = (gen: number) => {
    if (!video) return;
    let playResult: Promise<void>;
    try {
      playResult = video.play();
    } catch (error) {
      return onPlayFailure(error, gen);
    }
    void Promise.resolve(playResult).then(
      () => {
        if (ended || !running || gen !== resumeGeneration) return;
        playAbortRetries = 0;
        // Start encoding only after playback resumes so we never encode a stale pre-pause frame.
        if (activeTickGeneration !== gen && tickTimer === null) void tick(gen);
      },
      (error) => onPlayFailure(error, gen),
    );
  };

  const resume = () => {
    if (running || ended || !video) return;
    running = true;
    play(++resumeGeneration);
  };

  const setPortrait = (next: boolean) => {
    if (portrait === next || !context) return;
    portrait = next;
    // The right part of a portrait frame must not keep an old landscape picture. A landscape
    // frame covers the whole canvas, so it needs no fill.
    if (!next) return;
    context.fillStyle = "#000";
    context.fillRect(0, 0, CAMERA_FRAME_WIDTH, CAMERA_FRAME_HEIGHT);
  };

  /** Follows the backend: encode only while this page owns the feed and an app can see it. */
  const applyStatus = (read: AndroidCameraRead, owner: boolean) => {
    if (ended) return;
    if (!owner) {
      if (owned) finish("replaced", STOPPED_MESSAGES.replaced, true);
      return;
    }
    // Never treat an in-flight pre-stop `owner: true` status as confirming a held `start`.
    if (!owned && (channel.pendingStart || channel.awaitingStopRelease)) return;
    if (!owned) {
      owned = true;
      environment.clearTimeout(ownerTimer);
      ownerTimer = null;
    }
    lastPhysicalRotation = read.status.physicalRotation;
    setPortrait(cameraFrameIsPortrait(lastPhysicalRotation, fallbackPortrait()));
    // @ref LLP 0008#binary-messages-client-to-server — no encode while no app has a camera open
    if (read.status.inUse === false) {
      pause();
      setState("waiting");
    } else {
      setState("streaming");
      resume();
    }
  };

  // The listener is subscribed before the permission prompt, so a socket that closes during the
  // prompt ends the session with its refusal reason. Other messages count only after `start`.
  const listener: AndroidCameraChannelListener = {
    status: (read, owner) => {
      if (startSent) applyStatus(read, owner);
    },
    stopped: (reason) => {
      if (!startSent) return;
      // @ref LLP 0008#text-messages-server-to-client — `camera-stopped` goes only to the owner
      // Before this session owns the feed, a `replaced` or `stopped` was meant for an earlier
      // session on this socket. The `camera-status` that gives this session the feed comes later.
      if (!owned && reason !== "shutdown") return;
      finish(reason, STOPPED_MESSAGES[reason], true);
    },
    error: (code, message) => {
      if (ended || !startSent) return;
      // @ref LLP 0008#reload-queue — `live-unsupported` after UNIMPLEMENTED, `reload-failed` after a failed `start` detach
      // After UNIMPLEMENTED the owner gets `live-unsupported`, then `camera-stopped`. A `start` whose
      // detach reload fails gets `reload-failed` and no feed. Either way the backend took the feed
      // away or never gave it, so the session sends no `stop`.
      if (BACKEND_LIVE_FAILURES.has(code)) return finish("failed", message, true);
      // While this session's `start` waits for an earlier `stop` to release the feed, a transient
      // refusal answers that earlier request, not this `start`, which has not gone on the wire.
      if (
        !owned &&
        START_REFUSALS.has(code) &&
        !channel.pendingStart &&
        !channel.awaitingStopRelease
      )
        return finish("failed", message, true);
      if (owned && !IGNORED_STREAMING_ERRORS.has(code)) options.onError?.(message);
    },
    closed: (close: AndroidCameraChannelClose) =>
      fail(close.refusal?.message ?? BROWSER_CAMERA_CONNECTION_LOST),
  };

  const run = async () => {
    if (ended) return;
    setState("requesting");
    // `onState` can call `stop()`.
    if (ended) return;
    environment.window?.addEventListener("pagehide", onPageHide);
    if (channel.closed) return fail(BROWSER_CAMERA_NOT_CONNECTED);
    unsubscribe = channel.subscribe(listener);
    // Like serve-sim, a page that cannot capture at all never asks the embedding page.
    const mediaDevices = environment.navigator?.mediaDevices;
    if (
      !environment.isSecureContext ||
      typeof mediaDevices?.getUserMedia !== "function" ||
      !environment.document
    ) {
      return fail(
        environment.isSecureContext ? BROWSER_CAMERA_UNSUPPORTED : BROWSER_CAMERA_INSECURE,
      );
    }
    if (framePolicyBlocks(environment)) {
      requestFrameCameraPermission(environment);
      return fail(BROWSER_CAMERA_FRAME_BLOCKED);
    }

    let media: CameraStream;
    try {
      media = await mediaDevices.getUserMedia({
        video: {
          width: { ideal: CAMERA_FRAME_WIDTH },
          height: { ideal: CAMERA_FRAME_HEIGHT },
          frameRate: { ideal: CAMERA_FPS },
        },
        audio: false,
      });
    } catch (error) {
      const name = errorName(error);
      if (
        (name === "NotAllowedError" || name === "SecurityError") &&
        shouldAskFrameForCamera(environment)
      ) {
        requestFrameCameraPermission(environment);
        return fail(BROWSER_CAMERA_REFUSED_IN_FRAME);
      }
      return fail(browserCameraErrorMessage(error));
    }
    // The prompt can outlast the session. Release a camera that comes too late.
    if (ended) return stopTracks(media);
    stream = media;
    const tracks = media.getTracks();
    if (tracks.length === 0 || tracks.some((track) => track.readyState === "ended"))
      return fail(BROWSER_CAMERA_TRACK_ENDED);
    for (const track of tracks) track.addEventListener("ended", onTrackEnded);

    const element = environment.document.createElement("video");
    element.playsInline = true;
    element.muted = true;
    element.srcObject = media;
    video = element;
    // One canvas for the whole session. A new size each frame would reallocate its backing store.
    const surface = environment.document.createElement("canvas");
    surface.width = CAMERA_FRAME_WIDTH;
    surface.height = CAMERA_FRAME_HEIGHT;
    const surfaceContext = surface.getContext("2d", { alpha: false });
    if (!surfaceContext) return fail(BROWSER_CAMERA_NO_ENCODER);
    surfaceContext.fillStyle = "#000";
    surfaceContext.fillRect(0, 0, CAMERA_FRAME_WIDTH, CAMERA_FRAME_HEIGHT);
    canvas = surface;
    context = surfaceContext;
    try {
      await element.play();
    } catch (error) {
      return fail(browserCameraErrorMessage(error));
    }
    if (ended) return;
    // Paused until the backend says this page owns the feed and an app has a camera open.
    element.pause();
    if (channel.closed) return fail(BROWSER_CAMERA_CONNECTION_LOST);

    ownerTimer = environment.setTimeout(() => {
      if (!owned) fail(BROWSER_CAMERA_NO_ANSWER);
    }, options.ownerTimeoutMs ?? DEFAULT_OWNER_TIMEOUT_MS);
    startSent = true;
    channel.start();
  };

  void Promise.resolve()
    .then(run)
    .catch((error) => fail(browserCameraErrorMessage(error)));

  const cancelIfPending = (): boolean => {
    if (ended) return true;
    if (!startSent) {
      finish("stopped", null, true);
      return true;
    }
    if (!owned && channel.cancelPendingStart()) {
      finish("stopped", null, true);
      return true;
    }
    return false;
  };

  return {
    stop: () => finish("stopped", null),
    release: () => finish("stopped", null, true),
    cancelIfPending,
  };
}

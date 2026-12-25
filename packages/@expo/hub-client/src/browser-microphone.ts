import {
  type AndroidMicrophoneRead,
  type AndroidMicrophoneStoppedReason,
  androidMicrophoneWsUrlFor,
  encodeBrowserMicPcmFrame,
  isBrowserMicSampleRate,
  parseAndroidMicrophoneWsMessage,
} from "./android-microphone";
import { type SessionToken, sessionTokenProtocols } from "./session-token";

/**
 * Live audio from this browser's microphone into an Android emulator's microphone.
 *
 * The audio comes only from `getUserMedia` in this page. It never comes from a microphone of
 * the machine that runs the backend. The session captures mono signed 16-bit PCM in 20 ms
 * chunks and sends each chunk as one binary frame on `/ws/microphone`.
 */

/** The parts of the browser that a session uses. Tests replace them. */
export interface BrowserMicrophoneEnvironment {
  window: BrowserMicWindow | null;
  document: BrowserMicDocument | null;
  navigator: BrowserMicNavigator | null;
  /** Optional override for `window.sessionStorage` in tests. */
  sessionStorage?: BrowserMicStorage | null;
  /** False on a page that the browser gives no microphone, such as plain HTTP on a LAN. */
  isSecureContext: boolean;
  AudioContext: (new () => BrowserMicAudioContext) | null;
  AudioWorkletNode:
    | (new (context: any, name: string, options?: object) => BrowserMicWorkletNode)
    | null;
  WebSocket: new (url: string, protocols?: string[]) => BrowserMicSocket;
  createObjectURL: (blob: Blob) => string;
  revokeObjectURL: (url: string) => void;
}

interface BrowserMicParent {
  postMessage?(message: unknown, targetOrigin: string): void;
}

interface BrowserMicStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface BrowserMicWindow {
  parent?: BrowserMicParent | unknown;
  sessionStorage?: BrowserMicStorage | null;
  addEventListener(type: "pagehide", listener: () => void): void;
  removeEventListener(type: "pagehide", listener: () => void): void;
}

interface BrowserMicPolicy {
  allowsFeature?(feature: string): boolean;
}

interface BrowserMicDocument {
  permissionsPolicy?: BrowserMicPolicy;
  /** The name that Chromium still uses. */
  featurePolicy?: BrowserMicPolicy;
}

interface BrowserMicNavigator {
  mediaDevices?: {
    getUserMedia?(constraints: {
      audio: { echoCancellation: boolean };
      video: false;
    }): Promise<BrowserMicStream>;
  };
  permissions?: {
    query?(descriptor: { name: string }): Promise<{ state: string }>;
  };
}

interface BrowserMicTrack {
  readonly readyState?: string;
  stop(): void;
  addEventListener(type: "ended", listener: () => void): void;
  removeEventListener(type: "ended", listener: () => void): void;
}

interface BrowserMicStream {
  getTracks(): BrowserMicTrack[];
}

interface BrowserMicNode {
  connect(target: any): unknown;
  disconnect(): void;
}

interface BrowserMicWorkletNode extends BrowserMicNode {
  port: {
    onmessage: ((event: { data: unknown }) => void) | null;
    close?: () => void;
  };
}

interface BrowserMicAudioProcessEvent {
  inputBuffer: { numberOfChannels: number; getChannelData(channel: number): Float32Array };
}

interface BrowserMicScriptNode extends BrowserMicNode {
  onaudioprocess: ((event: BrowserMicAudioProcessEvent) => void) | null;
}

interface BrowserMicAudioContext {
  readonly sampleRate: number;
  readonly state: string;
  readonly destination: unknown;
  readonly audioWorklet?: { addModule(url: string): Promise<void> };
  resume(): Promise<void>;
  close(): Promise<void>;
  createMediaStreamSource(stream: any): BrowserMicNode;
  createGain(): BrowserMicNode & { gain: { value: number } };
  createScriptProcessor?(
    bufferSize: number,
    inputChannels: number,
    outputChannels: number,
  ): BrowserMicScriptNode;
}

interface BrowserMicSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  binaryType: string;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: any) => void): void;
}

function defaultEnvironment(): BrowserMicrophoneEnvironment {
  const scope = globalThis as Record<string, any>;
  return {
    window: scope.window ?? null,
    document: scope.document ?? null,
    navigator: scope.navigator ?? null,
    isSecureContext: scope.isSecureContext !== false,
    AudioContext: scope.AudioContext ?? scope.webkitAudioContext ?? null,
    AudioWorkletNode: scope.AudioWorkletNode ?? null,
    WebSocket: scope.WebSocket,
    createObjectURL: (blob) => URL.createObjectURL(blob),
    revokeObjectURL: (url) => URL.revokeObjectURL(url),
  };
}

/**
 * How a session ended.
 *
 * - `stopped`: `stop()`, a page that goes away, or a stop on the backend. No error.
 * - `replaced`: another source took the device's microphone.
 * - `shutdown`: the emulator or the backend stopped.
 * - `failed`: the browser gave no microphone, or the microphone or the socket went away.
 */
export interface BrowserMicrophoneEnd {
  reason: AndroidMicrophoneStoppedReason | "failed";
  /** A message for the user, or null for a clean stop. */
  error: string | null;
}

export interface BrowserMicrophoneSessionOptions {
  baseUrl: string;
  device: string | null;
  /** A gated backend's session token (see `./session-token`). */
  token?: SessionToken;
  /** The name that the microphone status shows for this stream. The backend's default is `browser`. */
  label?: string;
  /** The socket is open and audio flows. */
  onStreaming?: () => void;
  /** The backend reported the microphone's state. */
  onStatus?: (read: AndroidMicrophoneRead) => void;
  /** The backend refused something. The stream goes on unless `onEnd` follows. */
  onError?: (message: string) => void;
  /** The session ended and released the microphone. Called once, also after `stop()`. */
  onEnd?: (end: BrowserMicrophoneEnd) => void;
  /** The WebSocket close handshake finished (or there was no open socket). */
  onClosed?: () => void;
  /** Maximum time to wait for a suspended `AudioContext` to resume (Safari/WebKit guard). */
  resumeTimeoutMs?: number;
  /** Maximum time to wait for `/ws/microphone` to accept the stream (`mic-status`). */
  connectTimeoutMs?: number;
  environment?: Partial<BrowserMicrophoneEnvironment>;
}

export interface BrowserMicrophoneSession {
  /** Ends the session and releases the microphone. Safe at any time, and more than once. */
  stop(): void;
}

// @ref LLP 0010#framed-previews — protocol and sessionStorage marker shared with serve-sim and expo.dev
const FRAME_PERMISSION_REQUEST_TYPE = "serve-sim:permission-request";
const FRAME_PERMISSION_MICROPHONE = "microphone";
export const FRAME_MIC_PERMISSION_REQUESTED_KEY = "serve-sim:frame-permission-requested:microphone";

const POLICY_BLOCKED =
  "The page showing this preview blocks the microphone. Allow the microphone when that page asks, then try again.";
const REFUSED_IN_FRAME =
  "Microphone access was refused. Allow the microphone when the page showing this preview asks, or in your browser settings, then try again.";
const PERMISSION_DENIED =
  "Microphone permission was denied. Allow microphone access in your browser settings and try again.";
const NOT_FOUND = "No browser microphone was found.";
const NOT_READABLE = "Could not read from the browser microphone; another app may be using it.";
const INSECURE_PAGE =
  "Microphone capture needs a secure page. Open this page over HTTPS or on localhost.";
const NO_CAPTURE = "This browser does not support microphone capture.";
const NO_AUDIO = "This browser does not support audio capture.";
const TRACK_ENDED = "The browser microphone was disconnected.";
const CONNECT_FAILED = "Could not connect the browser microphone to the device.";
const CONNECTION_LOST = "The browser microphone lost its connection to the device.";

function deviceMismatchError(expected: string, actual: string | null): string {
  return actual
    ? `The browser microphone connected to ${actual} instead of ${expected}.`
    : `The browser microphone could not confirm connection to ${expected}.`;
}

const STOPPED_MESSAGES: Record<AndroidMicrophoneStoppedReason, string | null> = {
  replaced: "Browser microphone stopped because another source took over.",
  shutdown: "Browser microphone stopped because the device session ended.",
  stopped: null,
};

/** A message for the user from a `getUserMedia` or Web Audio failure. */
export function browserMicrophoneErrorMessage(error: unknown): string {
  const name = error instanceof Error || isNamed(error) ? error.name : "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError") return PERMISSION_DENIED;
  if (name === "NotFoundError" || name === "DevicesNotFoundError") return NOT_FOUND;
  // Chrome once used TrackStartError for a microphone that another app holds.
  if (name === "NotReadableError" || name === "TrackStartError") return NOT_READABLE;
  const message = error instanceof Error ? error.message : "";
  return message
    ? `Could not start the browser microphone: ${message}`
    : "Could not start the browser microphone.";
}

function isNamed(value: unknown): value is { name: string } {
  return (
    !!value && typeof value === "object" && typeof (value as { name?: unknown }).name === "string"
  );
}

function errorName(error: unknown): string {
  return error instanceof Error || isNamed(error) ? error.name : "";
}

function isPermissionRefusal(error: unknown): boolean {
  const name = errorName(error);
  return name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError";
}

function isFramed(view: BrowserMicWindow | null | undefined): view is BrowserMicWindow {
  return !!view && !!view.parent && view.parent !== view;
}

function readFramePolicy(
  document: BrowserMicDocument | null | undefined,
): BrowserMicPolicy | undefined {
  return document?.permissionsPolicy ?? document?.featurePolicy;
}

function readStorage(environment: BrowserMicrophoneEnvironment): BrowserMicStorage | null {
  try {
    if (environment.sessionStorage !== undefined) return environment.sessionStorage;
    return environment.window?.sessionStorage ?? null;
  } catch {
    return null;
  }
}

/** An embedded page can read whether its embedder allows the microphone. */
function isBlockedByPolicy({ window: view, document }: BrowserMicrophoneEnvironment): boolean {
  if (!isFramed(view) || !document) return false;
  const policy = readFramePolicy(document);
  try {
    return policy?.allowsFeature?.(FRAME_PERMISSION_MICROPHONE) === false;
  } catch {
    return false;
  }
}

/**
 * After a refused `getUserMedia` call in a frame, true when the frame policy lacks `microphone`
 * or the browser has no policy API to check it (e.g. Safari/Firefox). When the policy already
 * allows `microphone`, the refusal came from browser site settings instead.
 */
function shouldAskFrameForMicrophone({
  window: view,
  document,
}: BrowserMicrophoneEnvironment): boolean {
  if (!isFramed(view)) return false;
  const policy = readFramePolicy(document);
  if (!policy || typeof policy.allowsFeature !== "function") return true;
  try {
    return !policy.allowsFeature(FRAME_PERMISSION_MICROPHONE);
  } catch {
    return true;
  }
}

/**
 * Asks the embedding page to grant microphone access to this iframe and reloads it on grant.
 * @ref LLP 0010#framed-previews — why the embedding page, not the preview, grants frame permissions
 */
function requestFrameMicrophonePermission(environment: BrowserMicrophoneEnvironment): void {
  const view = environment.window;
  if (!isFramed(view)) return;
  try {
    readStorage(environment)?.setItem(FRAME_MIC_PERMISSION_REQUESTED_KEY, "1");
  } catch {
    // Restricted storage must not prevent posting the permission request.
  }
  try {
    // The request carries no user data, so any target origin is safe.
    (view.parent as BrowserMicParent).postMessage?.(
      { type: FRAME_PERMISSION_REQUEST_TYPE, permission: FRAME_PERMISSION_MICROPHONE },
      "*",
    );
  } catch {
    // Ignore unreachable or non-standard parent windows.
  }
}

export type BrowserMicrophoneFrameGrant = "allowed" | "unknown";

/**
 * On a later load in the same tab after this page asked the embedding page for microphone access:
 * - `"allowed"` when the frame policy now allows `microphone`
 * - `"unknown"` when the browser has no policy API to verify it
 * - `null` otherwise (or while the policy still blocks `microphone`, keeping the marker)
 */
export function takeFrameMicrophonePermissionGrant(
  environment?: Partial<BrowserMicrophoneEnvironment>,
): BrowserMicrophoneFrameGrant | null {
  const env = { ...defaultEnvironment(), ...environment };
  try {
    const storage = readStorage(env);
    if (!storage?.getItem(FRAME_MIC_PERMISSION_REQUESTED_KEY)) return null;
    if (!isFramed(env.window)) {
      storage.removeItem(FRAME_MIC_PERMISSION_REQUESTED_KEY);
      return null;
    }
    const policy = readFramePolicy(env.document);
    if (policy && typeof policy.allowsFeature === "function") {
      if (!policy.allowsFeature(FRAME_PERMISSION_MICROPHONE)) return null;
      storage.removeItem(FRAME_MIC_PERMISSION_REQUESTED_KEY);
      return "allowed";
    }
    storage.removeItem(FRAME_MIC_PERMISSION_REQUESTED_KEY);
    return "unknown";
  } catch {
    return null;
  }
}

/** A frame grant does not lift a denial that the browser has recorded for this page. */
export async function browserMayAllowMicrophone(
  environment?: Partial<BrowserMicrophoneEnvironment>,
): Promise<boolean> {
  const env = { ...defaultEnvironment(), ...environment };
  try {
    const status = await env.navigator?.permissions?.query?.({
      name: FRAME_PERMISSION_MICROPHONE,
    });
    return status ? status.state !== "denied" : true;
  } catch {
    return true;
  }
}

const CHUNK_SECONDS = 0.02;
const PROCESSOR_NAME = "expo-hub-microphone-capture";

const chunkSamples = (sampleRate: number) => Math.max(1, Math.round(sampleRate * CHUNK_SECONDS));

/**
 * The capture processor. The browser loads it into the audio thread from a Blob URL, so it is
 * text and cannot use this module's code. {@link PcmChunker} does the same work on the main
 * thread for the `ScriptProcessorNode` fallback; keep the two the same.
 *
 * It mixes the input channels to mono, clamps each sample to [-1, 1], writes it as a signed
 * 16-bit LE integer, and posts each full chunk as a transferred `ArrayBuffer`.
 */
const PROCESSOR_SOURCE = `
class MicrophoneCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = Math.max(1, Math.round(sampleRate * ${CHUNK_SECONDS}));
    this.view = new DataView(new ArrayBuffer(this.size * 2));
    this.filled = 0;
  }
  process(inputs) {
    const channels = inputs[0];
    if (!channels || channels.length === 0) return true;
    const frames = channels[0].length;
    for (let frame = 0; frame < frames; frame++) {
      let sum = 0;
      for (let channel = 0; channel < channels.length; channel++) sum += channels[channel][frame];
      const sample = Math.max(-1, Math.min(1, sum / channels.length));
      this.view.setInt16(
        this.filled * 2,
        Math.round(sample < 0 ? sample * 0x8000 : sample * 0x7fff),
        true,
      );
      if (++this.filled === this.size) {
        const chunk = this.view.buffer;
        this.port.postMessage(chunk, [chunk]);
        this.view = new DataView(new ArrayBuffer(this.size * 2));
        this.filled = 0;
      }
    }
    return true;
  }
}
registerProcessor("${PROCESSOR_NAME}", MicrophoneCapture);
`;

/** The main-thread twin of the capture processor. */
class PcmChunker {
  readonly #size: number;
  readonly #emit: (pcm: Uint8Array) => void;
  #view: DataView;
  #filled = 0;

  constructor(sampleRate: number, emit: (pcm: Uint8Array) => void) {
    this.#size = chunkSamples(sampleRate);
    this.#emit = emit;
    this.#view = new DataView(new ArrayBuffer(this.#size * 2));
  }

  push(channels: readonly Float32Array[]): void {
    const first = channels[0];
    if (!first) return;
    for (let frame = 0; frame < first.length; frame++) {
      let sum = 0;
      for (const channel of channels) sum += channel[frame] ?? 0;
      const sample = Math.max(-1, Math.min(1, sum / channels.length));
      this.#view.setInt16(
        this.#filled * 2,
        Math.round(sample < 0 ? sample * 0x8000 : sample * 0x7fff),
        true,
      );
      if (++this.#filled === this.#size) {
        this.#emit(new Uint8Array(this.#view.buffer));
        this.#view = new DataView(new ArrayBuffer(this.#size * 2));
        this.#filled = 0;
      }
    }
  }
}

/** Loads the capture processor. False means the browser cannot, so the fallback captures. */
async function loadCaptureProcessor(
  environment: BrowserMicrophoneEnvironment,
  context: BrowserMicAudioContext,
): Promise<boolean> {
  if (!environment.AudioWorkletNode || !context.audioWorklet?.addModule) return false;
  let url: string;
  try {
    url = environment.createObjectURL(
      new Blob([PROCESSOR_SOURCE], { type: "application/javascript" }),
    );
  } catch {
    return false;
  }
  try {
    await context.audioWorklet.addModule(url);
    return true;
  } catch {
    // For example, a Content Security Policy that does not allow a `blob:` worklet.
    return false;
  } finally {
    environment.revokeObjectURL(url);
  }
}

type Capture = { node: BrowserMicNode; detach: () => void };

function createWorkletCapture(
  environment: BrowserMicrophoneEnvironment,
  context: BrowserMicAudioContext,
  emit: (pcm: Uint8Array) => void,
): Capture | null {
  let node: BrowserMicWorkletNode;
  try {
    node = new environment.AudioWorkletNode!(context, PROCESSOR_NAME, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
    });
  } catch {
    return null;
  }
  node.port.onmessage = (event) => {
    if (event.data instanceof ArrayBuffer) emit(new Uint8Array(event.data));
  };
  return {
    node,
    detach: () => {
      node.port.onmessage = null;
      node.port.close?.();
    },
  };
}

/** The smallest buffer that `createScriptProcessor` takes and that holds one chunk. */
function scriptBufferSize(sampleRate: number): number {
  let size = 256;
  while (size < chunkSamples(sampleRate) && size < 16_384) size *= 2;
  return size;
}

function createScriptCapture(
  context: BrowserMicAudioContext,
  emit: (pcm: Uint8Array) => void,
): Capture | null {
  if (!context.createScriptProcessor) return null;
  const node = context.createScriptProcessor(scriptBufferSize(context.sampleRate), 2, 1);
  const chunker = new PcmChunker(context.sampleRate, emit);
  node.onaudioprocess = ({ inputBuffer }) => {
    const channels: Float32Array[] = [];
    for (let channel = 0; channel < inputBuffer.numberOfChannels; channel++) {
      channels.push(inputBuffer.getChannelData(channel));
    }
    chunker.push(channels);
  };
  return {
    node,
    detach: () => {
      node.onaudioprocess = null;
    },
  };
}

const SOCKET_OPEN = 1;
const STOP_MESSAGE = JSON.stringify({ type: "stop" });
const DEFAULT_RESUME_TIMEOUT_MS = 2_500;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const RESUME_TIMEOUT = "Could not start browser audio capture. Click to try again.";

/**
 * Asks for this browser's microphone and streams it to the device. It never calls back before
 * it returns. `stop()` works at every point, also while the permission prompt is open.
 */
export function startBrowserMicrophoneSession(
  options: BrowserMicrophoneSessionOptions,
): BrowserMicrophoneSession {
  const environment = { ...defaultEnvironment(), ...options.environment };
  let ended = false;
  /** True when the backend ended the stream, so it needs no stop message. */
  let endedByBackend = false;
  let streaming = false;
  let stream: BrowserMicStream | null = null;
  let context: BrowserMicAudioContext | null = null;
  let capture: Capture | null = null;
  const nodes: BrowserMicNode[] = [];
  let socket: BrowserMicSocket | null = null;
  /** Ends the wait for the socket to open or for a suspended AudioContext to resume. */
  let wake: (() => void) | null = null;
  let closedNotified = false;
  const notifyClosed = () => {
    if (closedNotified) return;
    closedNotified = true;
    options.onClosed?.();
  };

  const stopTracks = (media: BrowserMicStream) => {
    for (const track of media.getTracks()) {
      track.removeEventListener("ended", onTrackEnded);
      track.stop();
    }
  };

  /** Releases everything that the session holds now. Safe to call again. */
  const release = () => {
    environment.window?.removeEventListener("pagehide", onPageHide);
    if (stream) stopTracks(stream);
    stream = null;
    capture?.detach();
    capture = null;
    for (const node of nodes.splice(0)) {
      try {
        node.disconnect();
      } catch {
        // The node was never connected.
      }
    }
    const closingContext = context;
    context = null;
    if (closingContext && closingContext.state !== "closed") {
      try {
        void closingContext.close().catch(() => {});
      } catch {
        // The context is already closed.
      }
    }
    const closingSocket = socket;
    socket = null;
    if (closingSocket && closingSocket.readyState <= SOCKET_OPEN) {
      closingSocket.addEventListener("close", notifyClosed);
      try {
        if (closingSocket.readyState === SOCKET_OPEN && !endedByBackend) {
          closingSocket.send(STOP_MESSAGE);
        }
        closingSocket.close(1000, "stopped");
      } catch {
        // The socket is already closed.
        notifyClosed();
      }
    } else {
      notifyClosed();
    }
  };

  const finish = (reason: BrowserMicrophoneEnd["reason"], error: string | null) => {
    if (ended) return;
    ended = true;
    streaming = false;
    release();
    wake?.();
    options.onEnd?.({ reason, error });
  };
  const fail = (error: string) => finish("failed", error);

  function onTrackEnded() {
    fail(TRACK_ENDED);
  }
  function onPageHide() {
    finish("stopped", null);
  }

  const run = async () => {
    if (ended) return;
    environment.window?.addEventListener("pagehide", onPageHide);
    // @ref LLP 0010#framed-previews — check browser API support before requesting a frame reload
    const mediaDevices = environment.navigator?.mediaDevices;
    if (typeof mediaDevices?.getUserMedia !== "function") {
      return fail(environment.isSecureContext ? NO_CAPTURE : INSECURE_PAGE);
    }
    if (!environment.AudioContext) return fail(NO_AUDIO);
    if (isBlockedByPolicy(environment)) {
      requestFrameMicrophonePermission(environment);
      return fail(POLICY_BLOCKED);
    }

    let media: BrowserMicStream;
    try {
      media = await mediaDevices.getUserMedia({ audio: { echoCancellation: true }, video: false });
    } catch (error) {
      if (ended) return;
      if (isPermissionRefusal(error) && shouldAskFrameForMicrophone(environment)) {
        requestFrameMicrophonePermission(environment);
        return fail(REFUSED_IN_FRAME);
      }
      return fail(browserMicrophoneErrorMessage(error));
    }
    // The prompt can outlast the session. Release a microphone that comes too late.
    if (ended) return stopTracks(media);
    stream = media;
    const tracks = media.getTracks();
    if (tracks.some((track) => track.readyState === "ended")) {
      return fail(TRACK_ENDED);
    }
    for (const track of tracks) track.addEventListener("ended", onTrackEnded);

    const audio = new environment.AudioContext();
    context = audio;
    if (audio.state !== "running") {
      const resumeTimeoutMs = options.resumeTimeoutMs ?? DEFAULT_RESUME_TIMEOUT_MS;
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      await new Promise<void>((resolve, reject) => {
        wake = resolve;
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, resumeTimeoutMs);
        audio.resume().then(resolve, reject);
      }).finally(() => {
        if (timer !== null) clearTimeout(timer);
        wake = null;
      });
      if (ended) return;
      if (timedOut && audio.state !== "running") {
        return fail(RESUME_TIMEOUT);
      }
    }
    if (ended) return;
    const { sampleRate } = audio;
    if (!isBrowserMicSampleRate(sampleRate)) {
      return fail(
        `The browser microphone uses a sample rate of ${sampleRate} Hz, which is not supported.`,
      );
    }

    /** Live audio that waits is late audio, so a socket that is 0.5 s behind drops chunks. */
    const maxBufferedBytes = sampleRate;
    const send = (pcm: Uint8Array) => {
      const target = socket;
      if (!streaming || !target || target.readyState !== SOCKET_OPEN) return;
      if (target.bufferedAmount > maxBufferedBytes) return;
      try {
        target.send(encodeBrowserMicPcmFrame(pcm, sampleRate));
      } catch {
        // The socket closed between the check and the send. Its close event ends the session.
      }
    };

    const hasProcessor = await loadCaptureProcessor(environment, audio);
    if (ended) return;
    const active =
      (hasProcessor ? createWorkletCapture(environment, audio, send) : null) ??
      createScriptCapture(audio, send);
    if (!active) return fail(NO_AUDIO);
    capture = active;
    nodes.push(active.node);

    let accepted = false;
    let backendError: string | null = null;
    let live: BrowserMicSocket;
    try {
      live = new environment.WebSocket(
        androidMicrophoneWsUrlFor(options.baseUrl, options.device, {
          sampleRate,
          label: options.label,
        }),
        sessionTokenProtocols("android", options.token),
      );
    } catch {
      return fail(CONNECT_FAILED);
    }
    live.binaryType = "arraybuffer";
    socket = live;
    let resolveAccepted: (() => void) | null = null;
    live.addEventListener("message", (event: { data: unknown }) => {
      if (ended) return;
      const message = parseAndroidMicrophoneWsMessage(event.data);
      if (!message) return;
      if (message.type === "mic-status") {
        if (options.device && message.serial !== options.device) {
          fail(deviceMismatchError(options.device, message.serial));
          return;
        }
        const firstAccept = !accepted;
        accepted = true;
        backendError = null;
        options.onStatus?.(message.microphone);
        if (firstAccept) resolveAccepted?.();
      } else if (message.type === "error") {
        // The backend sends its reason before refusing an unaccepted socket. Once the stream is
        // accepted, keep errors non-sticky so a later network drop is not masked by an old frame error.
        if (!accepted) backendError = message.error;
        options.onError?.(message.error);
      } else {
        endedByBackend = true;
        finish(message.reason, STOPPED_MESSAGES[message.reason]);
      }
    });
    const onDrop = () => fail(backendError ?? (accepted ? CONNECTION_LOST : CONNECT_FAILED));
    live.addEventListener("close", onDrop);
    live.addEventListener("error", onDrop);
    const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    let connectTimedOut = false;
    let connectTimer: ReturnType<typeof setTimeout> | null = null;
    await new Promise<void>((resolve) => {
      wake = resolve;
      resolveAccepted = resolve;
      connectTimer = setTimeout(() => {
        connectTimedOut = true;
        resolve();
      }, connectTimeoutMs);
    }).finally(() => {
      if (connectTimer !== null) clearTimeout(connectTimer);
      resolveAccepted = null;
      wake = null;
    });
    if (ended) return;
    if (connectTimedOut && !accepted) {
      return fail(CONNECT_FAILED);
    }

    // The gain is 0, so the microphone never plays on the speakers. The path to the destination
    // only makes the browser run the capture node.
    const source = audio.createMediaStreamSource(media);
    const gain = audio.createGain();
    gain.gain.value = 0;
    nodes.push(source, gain);
    source.connect(active.node);
    active.node.connect(gain);
    gain.connect(audio.destination);
    streaming = true;
    options.onStreaming?.();
  };

  void Promise.resolve()
    .then(run)
    .catch((error) => fail(browserMicrophoneErrorMessage(error)));

  return { stop: () => finish("stopped", null) };
}

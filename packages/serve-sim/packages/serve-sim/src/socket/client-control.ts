import { simEndpoint } from "../client/utils/sim-endpoint";
import {
  MAX_CAMERA_WS_FRAME_BYTES,
  MAX_MIC_PCM_BYTES,
  MAX_MIC_SAMPLE_RATE,
  MIN_MIC_SAMPLE_RATE,
} from "./control-utils";

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

// Everything the preview page asks of the host — simulator actions, simulator
// settings, and the SSE side-channels — rides one WebSocket (`/exec-ws`).
// Pooled fetches are not used: every tab holds long-lived HTTP streams
// (MJPEG), and the browser's six-connections-per-origin cap let pooled
// requests starve with multiple tabs open. The channel is intentionally
// WS-only with no HTTP fallback — a broken socket surfaces as an error
// instead of silently degrading back into the starvation it exists to fix.

const CONNECT_TIMEOUT_MS = 5_000;
const STREAM_RETRY_MS = 2_000;

type SocketReply = {
  id?: number;
  sub?: number;
  data?: string;
  end?: boolean;
  ready?: boolean;
  cameraStopped?: string;
  micStopped?: string;
  error?: string;
} & Partial<ExecResult> & { status?: Record<string, string>; ok?: boolean };

interface PendingRequest {
  resolve: (reply: SocketReply) => void;
  reject: (err: unknown) => void;
}

interface ActiveSubscription {
  onData: (chunk: string) => void;
  onEnd: () => void;
}

let socketPromise: Promise<WebSocket> | null = null;
let openSocket: WebSocket | null = null;
let nextRequestId = 1;
let nextSubId = 1;
const pendingRequests = new Map<number, PendingRequest>();
const activeSubscriptions = new Map<number, ActiveSubscription>();
const disconnectListeners = new Set<() => void>();
const cameraStoppedListeners = new Map<string, Set<() => void>>();
const micStoppedListeners = new Map<string, Set<() => void>>();

export function onCameraStopped(udid: string, listener: () => void): () => void {
  const listeners = cameraStoppedListeners.get(udid) ?? new Set<() => void>();
  listeners.add(listener);
  cameraStoppedListeners.set(udid, listeners);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) cameraStoppedListeners.delete(udid);
  };
}

export function onMicStopped(udid: string, listener: () => void): () => void {
  const key = udid.toUpperCase();
  const listeners = micStoppedListeners.get(key) ?? new Set<() => void>();
  listeners.add(listener);
  micStoppedListeners.set(key, listeners);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) micStoppedListeners.delete(key);
  };
}

export function onExecDisconnect(listener: () => void): () => void {
  disconnectListeners.add(listener);
  return () => {
    disconnectListeners.delete(listener);
  };
}

function execSocketUrl(): string {
  const url = new URL(simEndpoint("exec-ws"), window.location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

function rejectAllPending(reason: Error): void {
  for (const pending of pendingRequests.values()) pending.reject(reason);
  pendingRequests.clear();
}

// Closes the socket that the page has now. Null while the page has no socket.
let closeCurrentSocket: (() => void) | null = null;

/**
 * Ends the control socket of the page at once, as a closed connection does: each request in
 * flight is rejected, each disconnect listener runs, and the next request opens a new socket. It
 * does not wait for the browser to report the close: a connection that is open on one side only
 * (a proxy or a network that dropped it) does not report one.
 *
 * The caller is a request that had no reply before its time limit. The server knows the socket,
 * not the request, so only the close tells it that the page gave the request up: the server ends
 * each claim of the socket, and gives it no new one for a request that is still in progress.
 */
// @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 12: a command with no reply ends the socket
export function resetExecSocket(): void {
  closeCurrentSocket?.();
}

// A token outside the subprotocol charset cannot go in the handshake, so it goes in the first frame.
function connectExecSocket(token: string): { ws: WebSocket; sendsToken: boolean } {
  try {
    return { ws: new WebSocket(execSocketUrl(), [`serve-sim.token.${token}`]), sendsToken: false };
  } catch {
    return { ws: new WebSocket(execSocketUrl()), sendsToken: true };
  }
}

function openExecSocket(): Promise<WebSocket> {
  socketPromise ??= new Promise<WebSocket>((resolve, reject) => {
    let settled = false;
    const token = window.__SIM_PREVIEW__?.execToken ?? "";
    let ws: WebSocket;
    let sendsToken: boolean;
    try {
      ({ ws, sendsToken } = connectExecSocket(token));
    } catch (e) {
      socketPromise = null;
      reject(e);
      return;
    }
    if (sendsToken) ws.onopen = () => ws.send(JSON.stringify({ token }));
    // Fail fast if the server never completes the handshake or auth — a
    // hung connection must not stall every request behind it.
    const connectTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socketPromise = null;
        reject(new Error("control socket connect timeout"));
        ws.close();
      }
    }, CONNECT_TIMEOUT_MS);
    ws.onmessage = (event) => {
      let msg: SocketReply;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (msg.ready) {
        if (!settled) {
          settled = true;
          clearTimeout(connectTimer);
          openSocket = ws;
          resolve(ws);
        }
        return;
      }
      if (typeof msg.cameraStopped === "string") {
        for (const listener of Array.from(cameraStoppedListeners.get(msg.cameraStopped) ?? []))
          listener();
        return;
      }
      if (typeof msg.micStopped === "string") {
        for (const listener of Array.from(
          micStoppedListeners.get(msg.micStopped.toUpperCase()) ?? [],
        ))
          listener();
        return;
      }
      if (typeof msg.sub === "number") {
        const subscription = activeSubscriptions.get(msg.sub);
        if (!subscription) return;
        if (msg.end) {
          activeSubscriptions.delete(msg.sub);
          subscription.onEnd();
        } else if (typeof msg.data === "string") {
          subscription.onData(msg.data);
        }
        return;
      }
      if (typeof msg.id !== "number") return;
      const pending = pendingRequests.get(msg.id);
      if (!pending) return;
      pendingRequests.delete(msg.id);
      pending.resolve(msg);
    };
    let failed = false;
    let release = () => {};
    const fail = () => {
      if (failed) return;
      failed = true;
      release();
      socketPromise = null;
      openSocket = null;
      const err = new Error("control socket closed — reload the page if this persists");
      rejectAllPending(err);
      for (const listener of Array.from(disconnectListeners)) listener();
      const subscriptions = [...activeSubscriptions.values()];
      activeSubscriptions.clear();
      for (const subscription of subscriptions) subscription.onEnd();
      if (!settled) {
        settled = true;
        clearTimeout(connectTimer);
        reject(err);
      }
    };
    ws.onerror = fail;
    ws.onclose = fail;
    const closeNow = () => {
      fail();
      // A late message of this socket must not reach the listeners of the next one.
      ws.onmessage = null;
      try {
        ws.close();
      } catch {}
    };
    closeCurrentSocket = closeNow;
    release = () => {
      if (closeCurrentSocket === closeNow) closeCurrentSocket = null;
    };
  });
  return socketPromise;
}

async function socketRequest(
  body: Record<string, unknown>,
  signal?: AbortSignal,
  beforeSend?: () => void,
): Promise<SocketReply> {
  const ws = await openExecSocket();
  if (ws.readyState !== WebSocket.OPEN) throw new Error("control socket not open");
  // A request whose signal ended during the wait for the socket is not sent, and its hook does
  // not run.
  if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  // Runs in the same task as `ws.send` below, after the wait for the socket. If it throws, the
  // request is not sent.
  beforeSend?.();
  return new Promise<SocketReply>((resolve, reject) => {
    const id = nextRequestId++;
    const onAbort = () => {
      pendingRequests.delete(id);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    pendingRequests.set(id, {
      resolve: (reply) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(reply);
      },
      reject: (err) => {
        signal?.removeEventListener("abort", onAbort);
        reject(err);
      },
    });
    ws.send(JSON.stringify({ id, ...body }));
  });
}

const DEVICE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const deviceTextEncoder = new TextEncoder();
let cachedDeviceUdid = "";
let cachedDeviceBytes: Uint8Array | null = null;

function encodedDevice(udid: string): Uint8Array | null {
  if (udid === cachedDeviceUdid && cachedDeviceBytes) return cachedDeviceBytes;
  if (!DEVICE_ID.test(udid)) return null;
  cachedDeviceUdid = udid;
  cachedDeviceBytes = deviceTextEncoder.encode(udid);
  return cachedDeviceBytes;
}

export function stopCameraFrames(udid: string): void {
  const ws = openSocket;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const device = encodedDevice(udid);
  if (!device) return;
  const message = new Uint8Array(2 + device.length);
  message[0] = 2;
  message[1] = device.length;
  message.set(device, 2);
  try {
    ws.send(message);
  } catch {}
}

// Camera frames and mic audio share this socket, and both are dropped when the browser's send
// queue is too long. The check uses the queue as it will be after the send. A camera frame must
// leave the last part of the queue for mic audio. Before, both checked the queue as it was
// before the send, against the same limit: on a slow link, each camera frame took the queue past
// the limit again, and most of the 20 ms mic chunks in between were dropped.
// @ref LLP 0026#ios-browser-microphone-transport — rule 6: camera frames leave room for mic audio
const MAX_SEND_QUEUE_BYTES = 512 * 1024;
const MIC_SEND_QUEUE_HEADROOM_BYTES = 128 * 1024;
const MAX_CAMERA_SEND_QUEUE_BYTES = MAX_SEND_QUEUE_BYTES - MIC_SEND_QUEUE_HEADROOM_BYTES;

export type CameraFrameSendResult = "sent" | "dropped" | "disconnected";

export function sendCameraFrame(udid: string, frame: Uint8Array): CameraFrameSendResult {
  const ws = openSocket;
  if (!ws || ws.readyState !== WebSocket.OPEN) return "disconnected";
  if (!frame.length || frame.length > MAX_CAMERA_WS_FRAME_BYTES) return "dropped";
  const device = encodedDevice(udid);
  if (!device) return "dropped";
  const messageBytes = 2 + device.length + frame.length;
  // An empty queue takes a frame of any valid size: a frame larger than the camera's part of the
  // queue would never go otherwise.
  if (ws.bufferedAmount > 0 && ws.bufferedAmount + messageBytes > MAX_CAMERA_SEND_QUEUE_BYTES) {
    return "dropped";
  }
  const message = new Uint8Array(messageBytes);
  message[0] = 1;
  message[1] = device.length;
  message.set(device, 2);
  message.set(frame, 2 + device.length);
  try {
    ws.send(message);
    return "sent";
  } catch {
    return "disconnected";
  }
}

export type MicAudioSendResult = "sent" | "dropped" | "disconnected";

export function sendMicAudio(
  udid: string,
  pcm: Uint8Array,
  sampleRate: number,
): MicAudioSendResult {
  const ws = openSocket;
  if (!ws || ws.readyState !== WebSocket.OPEN) return "disconnected";
  if (!pcm.length || pcm.length > MAX_MIC_PCM_BYTES || pcm.length % 2 !== 0) return "dropped";
  if (
    !Number.isInteger(sampleRate) ||
    sampleRate < MIN_MIC_SAMPLE_RATE ||
    sampleRate > MAX_MIC_SAMPLE_RATE
  ) {
    return "dropped";
  }
  const device = encodedDevice(udid);
  if (!device) return "dropped";
  const messageBytes = 2 + device.length + 4 + pcm.length;
  if (ws.bufferedAmount + messageBytes > MAX_SEND_QUEUE_BYTES) return "dropped";
  const message = new Uint8Array(messageBytes);
  message[0] = 3;
  message[1] = device.length;
  message.set(device, 2);
  new DataView(message.buffer, message.byteOffset, message.byteLength).setUint32(
    2 + device.length,
    sampleRate,
    false,
  );
  message.set(pcm, 2 + device.length + 4);
  try {
    ws.send(message);
    return "sent";
  } catch {
    return "disconnected";
  }
}

export function stopMicAudio(udid: string): void {
  const ws = openSocket;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const device = encodedDevice(udid);
  if (!device) return;
  const message = new Uint8Array(2 + device.length);
  message[0] = 4;
  message[1] = device.length;
  message.set(device, 2);
  try {
    ws.send(message);
  } catch {}
}

/**
 * One simulator action, run by the host as a fixed program and argument array. A gated preview
 * accepts only these: the link is shareable, so it must not also be a shell on the host machine.
 */
export async function runHostAction(
  action: string,
  params?: Record<string, string | number | boolean | string[] | undefined>,
  opts?: { signal?: AbortSignal; beforeSend?: () => void },
): Promise<ExecResult> {
  const reply = await socketRequest({ action, params }, opts?.signal, opts?.beforeSend);
  if (reply.error) {
    return { stdout: "", stderr: reply.error, exitCode: 1 };
  }
  return {
    stdout: reply.stdout ?? "",
    stderr: reply.stderr ?? "",
    exitCode: reply.exitCode ?? 1,
  };
}

export interface UiRequestPayload {
  device: string;
  option?: string;
  value?: string;
}

/**
 * Simulator-settings request, handled in-process by the preview server (just
 * the underlying simctl/ax-tool spawn — no `node <cli>` shell round-trip).
 * Resolves to the settings map for status requests; rejects with the server's
 * error message for invalid requests or failed sets.
 */
export async function hostUiRequest(
  payload: UiRequestPayload,
  opts?: { signal?: AbortSignal },
): Promise<Record<string, string> | null> {
  const reply = await socketRequest({ ui: payload }, opts?.signal);
  if (reply.error) throw new Error(reply.error);
  return reply.status ?? null;
}

export interface HostEventStream {
  onmessage: ((event: { data: string }) => void) | null;
  onerror: (() => void) | null;
  close(): void;
}

/**
 * EventSource-shaped subscription to one of the middleware's SSE routes,
 * carried over the shared control socket. Resubscribes (with backoff) when
 * the socket drops or the upstream ends, mirroring EventSource's native
 * auto-reconnect; `onerror` fires on each interruption.
 */
export function openHostEventStream(path: string): HostEventStream {
  const stream: HostEventStream = { onmessage: null, onerror: null, close: () => {} };
  let closed = false;
  let subId: number | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let sseBuffer = "";

  const handleChunk = (chunk: string) => {
    sseBuffer += chunk.replace(/\r\n/g, "\n");
    let boundary: number;
    while ((boundary = sseBuffer.indexOf("\n\n")) !== -1) {
      const block = sseBuffer.slice(0, boundary);
      sseBuffer = sseBuffer.slice(boundary + 2);
      const data = block
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n");
      if (data) stream.onmessage?.({ data });
    }
  };

  const scheduleRetry = () => {
    if (closed || retryTimer) return;
    stream.onerror?.();
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void subscribe();
    }, STREAM_RETRY_MS);
  };

  const subscribe = async () => {
    if (closed) return;
    try {
      const ws = await openExecSocket();
      if (closed) return;
      sseBuffer = "";
      subId = nextSubId++;
      activeSubscriptions.set(subId, { onData: handleChunk, onEnd: scheduleRetry });
      ws.send(JSON.stringify({ sub: subId, path }));
    } catch {
      scheduleRetry();
    }
  };

  void subscribe();

  stream.close = () => {
    closed = true;
    if (retryTimer) clearTimeout(retryTimer);
    if (subId !== null) {
      activeSubscriptions.delete(subId);
      try {
        openSocket?.send(JSON.stringify({ unsub: subId }));
      } catch {}
      subId = null;
    }
  };
  return stream;
}

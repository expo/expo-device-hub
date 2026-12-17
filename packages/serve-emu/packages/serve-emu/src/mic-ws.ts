import { MIC_BUSY_ERROR, type MicInjectors, type MicStreamEndReason } from "./mic-injector.ts";
import { assertStreamSampleRate } from "./mic-jitter-buffer.ts";
import { MicrophoneInputError } from "./microphone.ts";
import type { MicrophoneStatus } from "./shared/api-contracts.ts";
import {
  parseWsMicClientJson,
  type WsMicServerMessage,
  type WsMicStoppedReason,
} from "./shared/websocket-contracts.ts";

/**
 * `/ws/microphone`: a browser or agent streams live PCM into one emulator's microphone.
 *
 * This socket is separate from the video `/ws`, so it needs no stream session and cannot slow
 * the video. It has its own transport-agnostic surface, {@link MicSocket}, because it reads
 * binary frames, which {@link StreamSocket} ignores.
 *
 * Wire format:
 *
 * - Binary, client to server: bytes 0 to 3 are the sample rate as a uint32 LE, from 8,000 to
 *   192,000 Hz. The other bytes are mono signed 16-bit LE PCM at that rate. A frame is at most
 *   {@link MAX_MIC_WS_FRAME_BYTES}. {@link encodeMicPcmFrame} and {@link decodeMicPcmFrame}
 *   are the reference.
 * - Text, client to server: `{ "type": "stop" }` ends the stream, and the server replies with a
 *   `mic-status` and closes with 1000. A text frame is at most {@link MAX_MIC_WS_TEXT_BYTES}.
 * - Text, server to client: `{ type: "mic-status", microphone }` when the stream starts and
 *   after a stop; `{ type: "mic-stopped", reason }` before the server closes a socket whose
 *   stream another source replaced (`replaced`), an HTTP `DELETE` stopped (`stopped`), or an
 *   emulator or server stop ended (`shutdown`); `{ type: "error", error }` for a bad frame.
 *
 * A frame that is too large closes the socket with 1009. A bad frame gets an `error` and the
 * socket stays open. Only the newest socket, upload, or stop owns the microphone. When a client
 * closes its socket, the microphone sends silence and the `injectAudio` call stays open
 * (LLP 0026, Android rule 3).
 */

/** The largest binary frame: about 1.4 s of 48 kHz audio. Larger frames close with 1009. */
export const MAX_MIC_WS_FRAME_BYTES = 256 * 1024;
/** The largest text frame, in UTF-8 bytes. Larger frames close with 1009. */
export const MAX_MIC_WS_TEXT_BYTES = 4 * 1024;
/** The sample rate header of a binary frame. */
const MIC_WS_FRAME_HEADER_BYTES = 4;
/** The rate a socket reports before its first frame, when the upgrade names none. */
const DEFAULT_MIC_WS_SAMPLE_RATE = 44_100;
/** The label a socket reports when the upgrade names none. */
const DEFAULT_MIC_WS_LABEL = "browser";
const MAX_LABEL_LENGTH = 200;

/** A binary frame that does not follow the wire format. The socket stays open. */
export class MicPcmFrameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MicPcmFrameError";
  }
}

/** Builds one binary frame. Throws a `RangeError` for an unsupported rate. */
export function encodeMicPcmFrame(pcm: Uint8Array, sampleRate: number): Uint8Array {
  assertStreamSampleRate(sampleRate);
  const frame = new Uint8Array(MIC_WS_FRAME_HEADER_BYTES + pcm.byteLength);
  new DataView(frame.buffer).setUint32(0, sampleRate, true);
  frame.set(pcm, MIC_WS_FRAME_HEADER_BYTES);
  return frame;
}

/**
 * Reads one binary frame. The PCM is a view into `frame`, not a copy. A trailing odd byte stays,
 * and the jitter buffer drops it.
 */
export function decodeMicPcmFrame(frame: Uint8Array): { sampleRate: number; pcm: Uint8Array } {
  if (frame.byteLength < MIC_WS_FRAME_HEADER_BYTES) {
    throw new MicPcmFrameError(
      `a PCM frame needs at least ${MIC_WS_FRAME_HEADER_BYTES} bytes for its sample rate`,
    );
  }
  const sampleRate = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(
    0,
    true,
  );
  try {
    assertStreamSampleRate(sampleRate);
  } catch (error) {
    throw new MicPcmFrameError(error instanceof Error ? error.message : String(error));
  }
  return { sampleRate, pcm: frame.subarray(MIC_WS_FRAME_HEADER_BYTES) };
}

/**
 * The upgrade's optional `?sampleRate=<hz>` and `?label=<text>`. Throws a
 * {@link MicrophoneInputError} (400) for a bad value.
 */
export function parseMicSocketOptions(params: URLSearchParams): {
  sampleRate: number;
  label: string;
} {
  const rawRate = params.get("sampleRate");
  let sampleRate = DEFAULT_MIC_WS_SAMPLE_RATE;
  if (rawRate !== null) {
    sampleRate = /^\d+$/.test(rawRate) ? Number(rawRate) : Number.NaN;
    try {
      assertStreamSampleRate(sampleRate);
    } catch (error) {
      throw new MicrophoneInputError(error instanceof Error ? error.message : String(error));
    }
  }
  const label = params.get("label")?.trim() || DEFAULT_MIC_WS_LABEL;
  if (label.length > MAX_LABEL_LENGTH) {
    throw new MicrophoneInputError(`label must be at most ${MAX_LABEL_LENGTH} characters`);
  }
  return { sampleRate, label };
}

/**
 * The transport-agnostic microphone socket. `server.ts` adapts Bun's `ServerWebSocket` with
 * {@link fromBunMicSocket}, and an embedding host adapts a `ws` socket with
 * {@link fromWsMicSocket}.
 */
export interface MicSocket {
  /** Sends one JSON text message. */
  send(text: string): void;
  close(code?: number, reason?: string): void;
  onBinaryMessage(handler: (data: Uint8Array) => void): void;
  onTextMessage(handler: (text: string) => void): void;
  /** Runs when the socket closes, from either side. */
  onClose(handler: () => void): void;
}

/** Handlers that `server.ts` calls from Bun's server-level `websocket` callbacks. */
export interface BunMicSocketHandlers {
  binary?: (data: Uint8Array) => void;
  text?: (text: string) => void;
  close?: () => void;
}

/** The slice of Bun's `ServerWebSocket` the adapter uses. */
export interface BunMicServerWebSocketLike {
  send(data: string): number;
  close(code?: number, reason?: string): void;
  data: { handlers?: BunMicSocketHandlers };
}

/** Adapts a Bun `ServerWebSocket`. `server.ts` dispatches to `ws.data.handlers`. */
export function fromBunMicSocket(ws: BunMicServerWebSocketLike): MicSocket {
  const handlers: BunMicSocketHandlers = (ws.data.handlers ??= {});
  return {
    send(text) {
      ws.send(text);
    },
    close(code, reason) {
      ws.close(code, reason);
    },
    onBinaryMessage(handler) {
      handlers.binary = handler;
    },
    onTextMessage(handler) {
      handlers.text = handler;
    },
    onClose(handler) {
      handlers.close = handler;
    },
  };
}

/** The slice of a `ws`-package socket the adapter uses, typed so serve-emu needs no `ws`. */
export interface WsMicWebSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: "message", listener: (data: unknown, isBinary: boolean) => void): unknown;
  on(event: "close", listener: () => void): unknown;
}

/** A `ws` payload as bytes: `ws` delivers a Buffer, an ArrayBuffer, or a Buffer array. */
function wsPayloadBytes(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) return Buffer.concat(data as Uint8Array[]);
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return new Uint8Array();
}

/** Adapts a `ws`-package socket, as an Expo DevTools plugin or Expo Device Hub gets one. */
export function fromWsMicSocket(ws: WsMicWebSocketLike): MicSocket {
  let onBinary: ((data: Uint8Array) => void) | undefined;
  let onText: ((text: string) => void) | undefined;
  let onCloseHandler: (() => void) | undefined;
  ws.on("message", (data, isBinary) => {
    if (isBinary) {
      onBinary?.(wsPayloadBytes(data));
      return;
    }
    if (!onText) return;
    if (typeof data === "string") {
      onText(data);
      return;
    }
    const bytes = wsPayloadBytes(data);
    // Avoid copying `bytes` into a new Buffer when decoding text frames.
    const view = Buffer.isBuffer(bytes)
      ? bytes
      : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    onText(view.toString());
  });
  ws.on("close", () => onCloseHandler?.());
  return {
    send(text) {
      ws.send(text);
    },
    close(code, reason) {
      ws.close(code, reason);
    },
    onBinaryMessage(handler) {
      onBinary = handler;
    },
    onTextMessage(handler) {
      onText = handler;
    },
    onClose(handler) {
      onCloseHandler = handler;
    },
  };
}

const STOPPED_REASONS: Record<MicStreamEndReason, WsMicStoppedReason> = {
  replaced: "replaced",
  stopped: "stopped",
  disposed: "shutdown",
  busy: "stopped",
};

/** A close reason must fit in a 125-byte control frame with its 2-byte code. */
function closeReason(reason: string): string {
  const bytes = Buffer.from(reason);
  return bytes.length <= 123 ? reason : bytes.subarray(0, 120).toString().replace(/�+$/, "");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Sends and closes without throwing, because the peer can be gone. */
function safely(action: () => void): void {
  try {
    action();
  } catch {
    // The socket already closed.
  }
}

function sendMicMessage(socket: MicSocket, message: WsMicServerMessage): void {
  safely(() => socket.send(JSON.stringify(message)));
}

/** Sends an `error` and closes the socket, for a socket that cannot start. */
export function refuseMicSocket(socket: MicSocket, error: string, code: number, reason: string) {
  sendMicMessage(socket, { type: "error", error });
  safely(() => socket.close(code, closeReason(reason)));
}

export type EarlyMicMessage = { kind: "binary"; data: Uint8Array } | { kind: "text"; text: string };

/**
 * Connects an open socket to a serial's microphone. The caller has checked access and that the
 * serial is an emulator. The socket starts a live stream that replaces the current source.
 */
export function attachMicSocket(
  socket: MicSocket,
  options: {
    injectors: MicInjectors;
    serial: string;
    sampleRate: number;
    label: string;
    earlyMessages?: readonly EarlyMicMessage[];
  },
): void {
  const injector = options.injectors.get(options.serial);
  let ended = false;
  let streamId: number;
  let status: MicrophoneStatus;
  try {
    ({ streamId, status } = injector.startStream({
      sampleRate: options.sampleRate,
      label: options.label,
      onEnd: (endReason) => {
        // Another source took the microphone, or the injector stopped, so this stream is gone.
        if (ended) return;
        ended = true;
        if (endReason === "busy") {
          sendMicMessage(socket, { type: "error", error: MIC_BUSY_ERROR });
        }
        const reason = STOPPED_REASONS[endReason];
        sendMicMessage(socket, { type: "mic-stopped", reason });
        safely(() => socket.close(reason === "shutdown" ? 1001 : 1000, reason));
      },
    }));
  } catch (error) {
    refuseMicSocket(socket, errorMessage(error), 1011, "microphone unavailable");
    return;
  }

  /** Ends this socket's stream, and closes the socket when `close` is set. */
  const finish = (close?: { code: number; reason: string }) => {
    if (ended) return;
    ended = true;
    const after = injector.endStream(streamId);
    if (!close) return;
    if (close.code === 1000) sendMicMessage(socket, { type: "mic-status", microphone: after });
    safely(() => socket.close(close.code, close.reason));
  };

  const handleBinary = (data: Uint8Array) => {
    if (ended) return;
    if (data.byteLength > MAX_MIC_WS_FRAME_BYTES) {
      finish({ code: 1009, reason: "message too large" });
      return;
    }
    try {
      const frame = decodeMicPcmFrame(data);
      // Defensive fallback: every source change or disposal already ends the socket via `onEnd`.
      if (!injector.pushStreamPcm(streamId, frame.pcm, frame.sampleRate)) {
        ended = true;
        sendMicMessage(socket, { type: "mic-stopped", reason: "stopped" });
        safely(() => socket.close(1000, "stopped"));
      }
    } catch (error) {
      sendMicMessage(socket, { type: "error", error: errorMessage(error) });
    }
  };
  const handleText = (text: string) => {
    if (ended) return;
    // Each UTF-16 unit is at least one UTF-8 byte, so a long string is too large at once.
    if (text.length > MAX_MIC_WS_TEXT_BYTES || Buffer.byteLength(text) > MAX_MIC_WS_TEXT_BYTES) {
      finish({ code: 1009, reason: "message too large" });
      return;
    }
    try {
      parseWsMicClientJson(text);
      finish({ code: 1000, reason: "stopped" });
    } catch (error) {
      sendMicMessage(socket, { type: "error", error: errorMessage(error) });
    }
  };
  socket.onClose(() => finish());
  socket.onBinaryMessage(handleBinary);
  socket.onTextMessage(handleText);
  if (!ended) sendMicMessage(socket, { type: "mic-status", microphone: status });
  if (options.earlyMessages) {
    for (const item of options.earlyMessages) {
      if (ended) break;
      if (item.kind === "binary") handleBinary(item.data);
      else handleText(item.text);
    }
  }
}

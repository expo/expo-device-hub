import { parseGesture, type Gesture } from "./control-contracts.ts";
import {
  type DeviceSize,
  type MicrophoneStatus,
  parseMicrophoneStatusResponse,
} from "./api-contracts.ts";

export type WsMessageOptions = {
  /** Set false when the sender does not need a JSON acknowledgement. */
  ack?: boolean;
  /** Set false to keep an action out of session recording. */
  record?: boolean;
};

export type WsGestureMessage = Gesture & WsMessageOptions;
export type WsResetVideoMessage = { type: "reset-video"; ack?: boolean };
export type WsClientMessage = WsGestureMessage | WsResetVideoMessage;

export type WsAckMessage = { ok: true };
/** Kept as a string for compatibility with the existing WebSocket wire format. */
export type WsFailureMessage = { ok: false; error: string };
export type WsVideoSessionMessage = { type: "video-session"; size: DeviceSize };
export type WsServerMessage = WsAckMessage | WsFailureMessage | WsVideoSessionMessage;

function record(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
  return value as Record<string, unknown>;
}

function optionalBoolean(value: unknown, name: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new TypeError(`${name} must be a boolean`);
  return value;
}

export function parseWsClientMessage(value: unknown): WsClientMessage {
  const source = record(value, "WebSocket client message");
  const ack = optionalBoolean(source.ack, "ack");
  if (source.type === "reset-video") {
    return { type: "reset-video", ...(ack === undefined ? {} : { ack }) };
  }

  const recordAction = optionalBoolean(source.record, "record");
  const gesture = parseGesture(source);
  return {
    ...gesture,
    ...(ack === undefined ? {} : { ack }),
    ...(recordAction === undefined ? {} : { record: recordAction }),
  } as WsGestureMessage;
}

export function parseWsClientJson(raw: string): WsClientMessage {
  try {
    return parseWsClientMessage(JSON.parse(raw) as unknown);
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new TypeError("WebSocket client message must be valid JSON");
    throw error;
  }
}

export function isWsClientMessage(value: unknown): value is WsClientMessage {
  try {
    parseWsClientMessage(value);
    return true;
  } catch {
    return false;
  }
}

export function parseWsServerMessage(value: unknown): WsServerMessage {
  const source = record(value, "WebSocket server message");
  if (source.type === "video-session") {
    const size = record(source.size, "video session size");
    if (
      typeof size.width !== "number" ||
      !Number.isFinite(size.width) ||
      size.width <= 0 ||
      typeof size.height !== "number" ||
      !Number.isFinite(size.height) ||
      size.height <= 0
    ) {
      throw new TypeError("video session dimensions must be positive finite numbers");
    }
    return { type: "video-session", size: { width: size.width, height: size.height } };
  }
  if (source.ok === true) return { ok: true };
  if (source.ok === false && typeof source.error === "string") {
    return { ok: false, error: source.error };
  }
  throw new TypeError("unsupported WebSocket server message");
}

export function parseWsServerJson(raw: string): WsServerMessage {
  try {
    return parseWsServerMessage(JSON.parse(raw) as unknown);
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new TypeError("WebSocket server message must be valid JSON");
    throw error;
  }
}

export function isWsServerMessage(value: unknown): value is WsServerMessage {
  try {
    parseWsServerMessage(value);
    return true;
  } catch {
    return false;
  }
}

/*
 * `/ws/microphone`. Binary frames carry PCM: bytes 0 to 3 are the sample rate as a uint32 LE, and
 * the rest is mono signed 16-bit LE PCM (see `encodeMicPcmFrame` in `src/mic-ws.ts`). The text
 * frames are below.
 */

/** Client to server: ends the stream. The server replies with a `mic-status` and closes. */
export type WsMicStopMessage = { type: "stop" };
export type WsMicClientMessage = WsMicStopMessage;

/** Why the server closed a microphone socket that it did not refuse. */
export const WS_MIC_STOPPED_REASONS = ["replaced", "stopped", "shutdown"] as const;
export type WsMicStoppedReason = (typeof WS_MIC_STOPPED_REASONS)[number];

export type WsMicStatusMessage = { type: "mic-status"; microphone: MicrophoneStatus };
export type WsMicStoppedMessage = { type: "mic-stopped"; reason: WsMicStoppedReason };
export type WsMicErrorMessage = { type: "error"; error: string };
export type WsMicServerMessage = WsMicStatusMessage | WsMicStoppedMessage | WsMicErrorMessage;

export function parseWsMicClientMessage(value: unknown): WsMicClientMessage {
  const source = record(value, "microphone WebSocket message");
  if (source.type === "stop") return { type: "stop" };
  throw new TypeError('microphone WebSocket message type must be "stop"');
}

export function parseWsMicClientJson(raw: string): WsMicClientMessage {
  try {
    return parseWsMicClientMessage(JSON.parse(raw) as unknown);
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new TypeError("microphone WebSocket message must be valid JSON");
    throw error;
  }
}

export function parseWsMicServerMessage(value: unknown): WsMicServerMessage {
  const source = record(value, "microphone WebSocket server message");
  if (source.type === "mic-status") {
    const { microphone } = parseMicrophoneStatusResponse({
      ok: true,
      microphone: source.microphone,
    });
    return { type: "mic-status", microphone };
  }
  if (source.type === "mic-stopped") {
    const reason = WS_MIC_STOPPED_REASONS.find((candidate) => candidate === source.reason);
    if (!reason) throw new TypeError("unsupported microphone stop reason");
    return { type: "mic-stopped", reason };
  }
  if (source.type === "error" && typeof source.error === "string") {
    return { type: "error", error: source.error };
  }
  throw new TypeError("unsupported microphone WebSocket server message");
}

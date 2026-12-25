import { apiUrl } from "./android-api-url";
import {
  type DeviceMicrophoneSource,
  type DeviceMicrophoneStatus,
  type DeviceMicrophoneStreamState,
} from "./types";

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const STREAM_STATES: readonly DeviceMicrophoneStreamState[] = [
  "idle",
  "waiting",
  "starting",
  "streaming",
  "paused",
];

function parseSource(payload: unknown): DeviceMicrophoneSource | null {
  const data = asRecord(payload);
  if (!data) return null;
  if (data.kind === "silence") return { kind: "silence" };
  const { label } = data;
  if (typeof label !== "string") return null;
  if (data.kind === "audio") {
    const { loop, positionMs, durationMs, finished } = data;
    if (typeof loop !== "boolean" || typeof finished !== "boolean") return null;
    if (!isFiniteNumber(positionMs) || !isFiniteNumber(durationMs)) return null;
    return { kind: "audio", label, loop, positionMs, durationMs, finished };
  }
  if (data.kind === "stream") {
    const { sampleRate, bufferedMs, droppedMs } = data;
    if (!isFiniteNumber(sampleRate) || !isFiniteNumber(bufferedMs) || !isFiniteNumber(droppedMs)) {
      return null;
    }
    return { kind: "stream", label, sampleRate, bufferedMs, droppedMs };
  }
  return null;
}

/** One accepted microphone status, from `/api/microphone` or from the socket. */
export interface AndroidMicrophoneRead {
  supported: boolean;
  status: DeviceMicrophoneStatus;
}

function parseMicrophone(payload: unknown): AndroidMicrophoneRead | null {
  const microphone = asRecord(payload);
  if (!microphone) return null;
  const { supported } = microphone;
  if (typeof supported !== "boolean") return null;
  const stream = STREAM_STATES.find((state) => state === microphone.stream);
  const source = parseSource(microphone.source);
  if (!stream || !source) return null;
  const lastError = typeof microphone.lastError === "string" ? microphone.lastError : null;
  return { supported, status: { supported, stream, source, lastError } };
}

export function parseAndroidMicrophoneStatus(payload: unknown): AndroidMicrophoneRead | null {
  const data = asRecord(payload);
  if (!data || data.ok !== true) return null;
  return parseMicrophone(data.microphone);
}

/** Why the backend closed a microphone socket that it did not refuse. */
export type AndroidMicrophoneStoppedReason = "replaced" | "stopped" | "shutdown";

const STOPPED_REASONS: readonly AndroidMicrophoneStoppedReason[] = [
  "replaced",
  "stopped",
  "shutdown",
];

/** One text message that the backend sends on `/ws/microphone`. */
export type AndroidMicrophoneWsMessage =
  | { type: "mic-status"; serial: string | null; microphone: AndroidMicrophoneRead }
  | { type: "mic-stopped"; reason: AndroidMicrophoneStoppedReason }
  | { type: "error"; error: string };

/** Reads the data of one socket message. Anything that is not a known text message is null. */
export function parseAndroidMicrophoneWsMessage(raw: unknown): AndroidMicrophoneWsMessage | null {
  if (typeof raw !== "string") return null;
  let data: Record<string, unknown> | null;
  try {
    data = asRecord(JSON.parse(raw));
  } catch {
    return null;
  }
  if (!data) return null;
  if (data.type === "mic-status") {
    const microphone = parseMicrophone(data.microphone);
    if (!microphone) return null;
    const rawSerial = asRecord(data.microphone)?.serial;
    const serial = typeof rawSerial === "string" && rawSerial.trim().length > 0 ? rawSerial : null;
    return { type: "mic-status", serial, microphone };
  }
  if (data.type === "mic-stopped") {
    const reason = STOPPED_REASONS.find((candidate) => candidate === data.reason);
    return reason ? { type: "mic-stopped", reason } : null;
  }
  if (data.type === "error" && typeof data.error === "string") {
    return { type: "error", error: data.error };
  }
  return null;
}

export function androidMicrophoneErrorMessage(status: number, payload: unknown): string {
  const data = asRecord(payload);
  if (data && typeof data.error === "string" && data.error.trim().length > 0) return data.error;
  const nested = asRecord(data?.error);
  if (nested && typeof nested.message === "string" && nested.message.trim().length > 0) {
    return nested.message;
  }
  return `Microphone update failed (${status})`;
}

/** The backend refuses a longer label, so a long file name is cut and not refused. */
const MAX_LABEL_LENGTH = 200;

function cleanLabel(label: string | undefined): string | null {
  const trimmed = label?.trim().slice(0, MAX_LABEL_LENGTH).trim();
  return trimmed ? trimmed : null;
}

/** `POST` path of an upload. Without `loop`, the file plays once. */
export function androidMicrophoneAudioPath(options: { loop?: boolean; label?: string } = {}) {
  const params = new URLSearchParams({ loop: String(options.loop ?? false) });
  const label = cleanLabel(options.label);
  if (label) params.set("label", label);
  return `/api/microphone/audio?${params}`;
}

/** `PATCH` path that changes the loop flag of the loaded file. */
export function androidMicrophoneLoopPath(loop: boolean): string {
  return `/api/microphone/audio?loop=${loop}`;
}

/** `POST` path of a replay. Without `loop`, the backend keeps the file's loop flag. */
export function androidMicrophoneReplayPath(options: { loop?: boolean } = {}): string {
  const path = "/api/microphone/replay";
  return options.loop === undefined ? path : `${path}?loop=${options.loop}`;
}

/** The live PCM socket of one device. The session token goes in a subprotocol, not here. */
export function androidMicrophoneWsUrlFor(
  baseUrl: string,
  device: string | null,
  options: { sampleRate?: number; label?: string } = {},
): string {
  const url = new URL(apiUrl(baseUrl, "/ws/microphone"));
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  // serve-emu routes the audio to this device; omitted → first available.
  if (device) url.searchParams.set("device", device);
  if (options.sampleRate !== undefined) {
    url.searchParams.set("sampleRate", String(options.sampleRate));
  }
  const label = cleanLabel(options.label);
  if (label) url.searchParams.set("label", label);
  return url.toString();
}

/** The sample rates that the backend takes on `/ws/microphone`, in Hz. */
export const BROWSER_MIC_MIN_SAMPLE_RATE = 8_000;
export const BROWSER_MIC_MAX_SAMPLE_RATE = 192_000;

export function isBrowserMicSampleRate(sampleRate: number): boolean {
  return (
    Number.isInteger(sampleRate) &&
    sampleRate >= BROWSER_MIC_MIN_SAMPLE_RATE &&
    sampleRate <= BROWSER_MIC_MAX_SAMPLE_RATE
  );
}

const PCM_FRAME_HEADER_BYTES = 4;

/**
 * Builds one binary socket frame: the sample rate as a uint32 LE, then mono signed 16-bit LE
 * PCM at that rate. Throws a `RangeError` for a rate that the backend refuses.
 */
export function encodeBrowserMicPcmFrame(pcm: Uint8Array, sampleRate: number): Uint8Array {
  if (!isBrowserMicSampleRate(sampleRate)) {
    throw new RangeError(
      `sample rate must be a whole number from ${BROWSER_MIC_MIN_SAMPLE_RATE} to ${BROWSER_MIC_MAX_SAMPLE_RATE} Hz`,
    );
  }
  const frame = new Uint8Array(PCM_FRAME_HEADER_BYTES + pcm.byteLength);
  new DataView(frame.buffer).setUint32(0, sampleRate, true);
  frame.set(pcm, PCM_FRAME_HEADER_BYTES);
  return frame;
}

/** Microphone state held by the viewer between reads. */
export interface AndroidMicrophoneState {
  status: DeviceMicrophoneStatus | null;
  supported: boolean;
}

export const NO_ANDROID_MICROPHONE: AndroidMicrophoneState = { status: null, supported: false };

function sameMicrophoneSource(a: DeviceMicrophoneSource, b: DeviceMicrophoneSource): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "silence") return true;
  if (a.kind === "audio" && b.kind === "audio") {
    return (
      a.label === b.label &&
      a.loop === b.loop &&
      a.positionMs === b.positionMs &&
      a.durationMs === b.durationMs &&
      a.finished === b.finished
    );
  }
  if (a.kind === "stream" && b.kind === "stream") {
    return (
      a.label === b.label &&
      a.sampleRate === b.sampleRate &&
      a.bufferedMs === b.bufferedMs &&
      a.droppedMs === b.droppedMs
    );
  }
  return false;
}

function sameMicrophoneStatus(
  a: DeviceMicrophoneStatus | null,
  b: DeviceMicrophoneStatus,
): boolean {
  return (
    a !== null &&
    a.supported === b.supported &&
    a.stream === b.stream &&
    a.lastError === b.lastError &&
    sameMicrophoneSource(a.source, b.source)
  );
}

/**
 * Fold one microphone read into the held state.
 *
 * A failed or unreadable read keeps the last good state, so a transient error does not hide the
 * microphone controls. A stale read started before a newer write or socket message, so it keeps
 * the state too. Unchanged reads return the same object so 2.5 s idle polls do not re-render.
 */
export function applyMicrophoneRead(
  state: AndroidMicrophoneState,
  read: AndroidMicrophoneRead | null,
  stale: boolean,
): AndroidMicrophoneState {
  if (!read || stale) return state;
  if (state.supported === read.supported && sameMicrophoneStatus(state.status, read.status)) {
    return state;
  }
  return { status: read.status, supported: read.supported };
}

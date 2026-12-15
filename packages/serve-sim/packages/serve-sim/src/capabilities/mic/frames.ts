import { existsSync } from "fs";
import net from "net";

import {
  MAX_MIC_PCM_BYTES,
  MAX_MIC_SAMPLE_RATE,
  MIN_MIC_SAMPLE_RATE,
} from "../../socket/control-utils";
import { isMicHelperSocketDownError, micHelperSocketFile } from "./helper";
import { micActionStreamSelection } from "./stream-selection";

// Sends the PCM of a viewer's browser microphone from `/exec-ws` to the mic helper of a device.
// @ref LLP 0026#ios-browser-microphone-transport — the relay and its claim

const HANDSHAKE_TIMEOUT_MS = 3_000;
const IDLE_TIMEOUT_MS = 10_000;
const MAX_HANDSHAKE_BYTES = 4096;
const MAX_PENDING_BYTES = 64 * 1024;

interface AudioStream {
  udid: string;
  sampleRate: number;
  socket: net.Socket;
  ready: boolean;
  draining: boolean;
  pending: Buffer[];
  pendingBytes: number;
  idle: ReturnType<typeof setTimeout>;
  handshake: ReturnType<typeof setTimeout>;
}

interface Claim {
  owner: symbol;
  // The helper's token for the stream selection that made this claim: `<helperInstance>-<count>`.
  // Another process can select the stream again, and another helper process can take the socket
  // path. The helper refuses a handshake that names a token other than its current one.
  selection: string;
}

// 16 hex digits of the helper process, a dash, and the count of the selection.
const STREAM_SELECTION = /^([0-9a-f]{16})-[1-9][0-9]*$/;

const streams = new Map<string, AudioStream>();
const claims = new Map<string, Claim>();
// Stops a reconnect on every chunk once the helper has left the stream source.
const refused = new Set<string>();

function normalizeUdid(udid: string): string {
  return udid.toUpperCase();
}

function drop(stream: AudioStream): void {
  if (streams.get(stream.udid) === stream) streams.delete(stream.udid);
  clearTimeout(stream.idle);
  clearTimeout(stream.handshake);
  stream.pending.length = 0;
  stream.pendingBytes = 0;
  if (!stream.socket.destroyed) stream.socket.destroy();
}

function refreshIdle(stream: AudioStream): void {
  if (typeof stream.idle.refresh === "function") {
    stream.idle.refresh();
  } else {
    clearTimeout(stream.idle);
    stream.idle = setTimeout(() => drop(stream), IDLE_TIMEOUT_MS);
    stream.idle.unref();
  }
}

function enqueue(stream: AudioStream, pcm: Buffer): void {
  const chunk = Buffer.from(pcm);
  while (stream.pending.length > 0 && stream.pendingBytes + chunk.length > MAX_PENDING_BYTES) {
    const dropped = stream.pending.shift()!;
    stream.pendingBytes -= dropped.length;
  }
  stream.pending.push(chunk);
  stream.pendingBytes += chunk.length;
}

function writeChunkToSocket(stream: AudioStream, pcm: Buffer): boolean {
  if (stream.socket.destroyed || !stream.socket.writable) {
    drop(stream);
    return false;
  }
  // Refresh idle only when bytes actually enter the socket, so a hung helper still times out while draining.
  refreshIdle(stream);
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(pcm.length, 0);
  let wrote = false;
  try {
    stream.socket.cork();
    stream.socket.write(header);
    stream.draining = !stream.socket.write(pcm);
    wrote = !stream.socket.destroyed;
  } catch {
    drop(stream);
    return false;
  } finally {
    if (!stream.socket.destroyed) {
      try {
        stream.socket.uncork();
      } catch {
        drop(stream);
        wrote = false;
      }
    }
  }
  return wrote && !stream.socket.destroyed;
}

function flushPending(stream: AudioStream): void {
  if (!stream.ready || stream.draining || stream.socket.destroyed) return;
  while (stream.pending.length > 0) {
    const next = stream.pending.shift()!;
    stream.pendingBytes -= next.length;
    if (!writeChunkToSocket(stream, next) || stream.draining || stream.socket.destroyed) {
      break;
    }
  }
}

function openStream(key: string, sampleRate: number, claim: Claim): AudioStream | null {
  const socketPath = micHelperSocketFile(key);
  if (!existsSync(socketPath)) {
    // No helper has the socket path, so the helper that made the token is gone. A helper that
    // starts later is another process and refuses this token.
    if (claims.get(key) === claim) claims.delete(key);
    return null;
  }

  const socket = net.createConnection(socketPath);
  const stream: AudioStream = {
    udid: key,
    sampleRate,
    socket,
    ready: false,
    draining: false,
    pending: [],
    pendingBytes: 0,
    idle: setTimeout(() => drop(stream), IDLE_TIMEOUT_MS),
    handshake: setTimeout(() => drop(stream), HANDSHAKE_TIMEOUT_MS),
  };
  stream.idle.unref();
  stream.handshake.unref();
  streams.set(key, stream);

  // The helper refused the claim, or no helper that can accept it serves the socket. The claim
  // ends with the stream, so `ownsMicAudioStream` and `micAudioStreamLost` agree, and the next
  // chunk does not connect again.
  const refuse = () => {
    if (streams.get(key) !== stream) return;
    refused.add(key);
    if (claims.get(key) === claim) claims.delete(key);
    drop(stream);
  };

  socket.once("connect", () => {
    if (streams.get(key) !== stream || stream.socket.destroyed) return;
    try {
      socket.write(
        `${JSON.stringify({
          action: "audio",
          sampleRate,
          channels: 1,
          selection: claim.selection,
        })}\n`,
      );
    } catch {
      drop(stream);
    }
  });

  let handshake = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    if (streams.get(key) !== stream || stream.ready) return;
    if (handshake.length + chunk.length > MAX_HANDSHAKE_BYTES) {
      // A peer that sends this is not the mic helper. A plain drop would connect again on the
      // next chunk, 50 times a second.
      refuse();
      return;
    }
    handshake = Buffer.concat([handshake, chunk]);
    const newline = handshake.indexOf(10);
    if (newline < 0) return;
    let reply: unknown;
    try {
      reply = JSON.parse(handshake.toString("utf8", 0, newline));
    } catch {
      // A reply that is not JSON does not come from a helper that will accept audio later.
      refuse();
      return;
    }
    // The helper compares the token itself. This second check is for a process that accepts a
    // handshake without one: its reply does not have the instance that made the token.
    if (
      reply &&
      typeof reply === "object" &&
      "ok" in reply &&
      reply.ok === true &&
      "helperInstance" in reply &&
      reply.helperInstance === helperInstanceOf(claim.selection)
    ) {
      clearTimeout(stream.handshake);
      handshake = Buffer.alloc(0);
      stream.ready = true;
      flushPending(stream);
    } else {
      refuse();
    }
  });

  socket.on("drain", () => {
    if (streams.get(key) !== stream) return;
    stream.draining = false;
    flushPending(stream);
  });

  socket.on("error", (error: NodeJS.ErrnoException) => {
    if (streams.get(key) !== stream) return;
    // A helper that crashed leaves its socket file behind with nobody listening. The helper that
    // made the token is gone, so the claim ends too.
    if (!stream.ready && isMicHelperSocketDownError(error)) {
      refuse();
      return;
    }
    drop(stream);
  });

  socket.on("close", () => {
    if (streams.get(key) !== stream) return;
    drop(stream);
  });
  return stream;
}

function helperInstanceOf(selection: string): string | undefined {
  return STREAM_SELECTION.exec(selection)?.[1];
}

/**
 * Gives the feed of a device to `owner`. `selection` is the `streamSelection` token that
 * serve-sim kept for the switch that selected the stream for this owner. Returns false, and
 * leaves the device with no claim, when `selection` is not a token: the helper accepts no audio
 * without one.
 */
export function claimMicAudioStream(udid: string, owner: symbol, selection: string): boolean {
  const key = normalizeUdid(udid);
  closeMicAudioStream(key);
  refused.delete(key);
  if (!helperInstanceOf(selection)) return false;
  claims.set(key, { owner, selection });
  return true;
}

/**
 * A stream source claims the feed for the socket that set it; any other source ends the claim.
 * `result` must be the object that `runHostActionAsync` returned: the token of the selection is
 * not in its stdout, and a copy of the object has none.
 */
export function applyMicActionResult(
  action: string,
  params: Record<string, unknown> | undefined,
  result: { exitCode: number },
  owner: symbol | null,
): void {
  if (result.exitCode !== 0 || typeof params?.udid !== "string") return;
  if (action !== "mic.enable" && action !== "mic.switch" && action !== "mic.disable") return;
  // @ref LLP 0026#ios-cli-host-actions-and-status — rule 7: the token of a stream selection stays in serve-sim
  const selection =
    action !== "mic.disable" && params.source === "stream"
      ? micActionStreamSelection(result)
      : undefined;
  if (owner && selection && claimMicAudioStream(params.udid, owner, selection)) return;
  // Every other result ends the claim of an earlier viewer: a disable, a source that is not
  // the stream, a stream selection whose socket closed before the action finished, and a
  // stream selection for which serve-sim has no token of the helper's form. In the last two,
  // the helper made a new selection, so the token of the earlier claim is not valid.
  closeMicAudioStream(params.udid);
}

/** The helper is gone or refused the stream. A full socket is only a temporary drop. */
export function micAudioStreamLost(udid: string): boolean {
  const key = normalizeUdid(udid);
  return refused.has(key) || !existsSync(micHelperSocketFile(key));
}

export function closeMicAudioStream(udid: string, owner?: symbol): void {
  const key = normalizeUdid(udid);
  if (owner !== undefined && claims.get(key)?.owner !== owner) return;
  claims.delete(key);
  const stream = streams.get(key);
  if (stream) drop(stream);
}

export function closeMicAudioStreams(owner: symbol): void {
  for (const [key, claim] of claims) {
    if (claim.owner === owner) closeMicAudioStream(key, owner);
  }
}

export function ownsMicAudioStream(udid: string, owner: symbol): boolean {
  return claims.get(normalizeUdid(udid))?.owner === owner;
}

export function writeMicAudio(
  udid: string,
  sampleRate: number,
  pcm: Buffer,
  owner: symbol,
): boolean {
  const key = normalizeUdid(udid);
  const claim = claims.get(key);
  if (
    !claim ||
    claim.owner !== owner ||
    pcm.length === 0 ||
    pcm.length > MAX_MIC_PCM_BYTES ||
    pcm.length % 2 !== 0 ||
    !Number.isInteger(sampleRate) ||
    sampleRate < MIN_MIC_SAMPLE_RATE ||
    sampleRate > MAX_MIC_SAMPLE_RATE
  ) {
    return false;
  }
  if (refused.has(key)) return false;

  let stream = streams.get(key);
  if (stream && stream.sampleRate !== sampleRate) {
    drop(stream);
    stream = undefined;
  }
  stream ??= openStream(key, sampleRate, claim) ?? undefined;
  if (!stream) return false;

  if (!stream.ready || stream.draining || stream.pending.length > 0) {
    enqueue(stream, pcm);
    return true;
  }
  return writeChunkToSocket(stream, pcm);
}

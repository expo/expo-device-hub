import { existsSync } from "fs";
import net from "net";

import { micHelperSocketFile } from "./mic-helper";
import {
  MAX_MIC_PCM_BYTES,
  MAX_MIC_SAMPLE_RATE,
  MIN_MIC_SAMPLE_RATE,
} from "./socket/control-utils";

export { MAX_MIC_PCM_BYTES, MAX_MIC_SAMPLE_RATE, MIN_MIC_SAMPLE_RATE };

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
  // The helper's ID for the stream selection that made this claim. Other processes can select
  // the stream again, so the helper refuses a reconnect that names an older selection.
  selection?: number;
}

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

function openStream(key: string, sampleRate: number): AudioStream | null {
  const socketPath = micHelperSocketFile(key);
  if (!existsSync(socketPath)) return null;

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

  const claim = claims.get(key);
  const refuse = () => {
    if (streams.get(key) !== stream) return;
    refused.add(key);
    if (claims.get(key) === claim) claims.delete(key);
    drop(stream);
  };

  socket.once("connect", () => {
    if (streams.get(key) !== stream || stream.socket.destroyed) return;
    const selection = claim?.selection;
    try {
      socket.write(
        `${JSON.stringify({
          action: "audio",
          sampleRate,
          channels: 1,
          ...(selection !== undefined ? { selection } : {}),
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
      drop(stream);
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
    if (reply && typeof reply === "object" && "ok" in reply && reply.ok === true) {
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
    // A helper that crashed leaves its socket file behind with nobody listening.
    if (
      !stream.ready &&
      (error.code === "ECONNREFUSED" || error.code === "ENOENT" || error.code === "ENOTSOCK")
    ) {
      refused.add(key);
    }
    drop(stream);
  });

  socket.on("close", () => {
    if (streams.get(key) !== stream) return;
    drop(stream);
  });
  return stream;
}

export function claimMicAudioStream(udid: string, owner: symbol, selection?: number): void {
  const key = normalizeUdid(udid);
  closeMicAudioStream(key);
  refused.delete(key);
  claims.set(key, { owner, selection });
}

function parseStreamSelection(stdout: string | undefined): number | undefined {
  try {
    const value = (JSON.parse(stdout ?? "") as { streamSelection?: unknown }).streamSelection;
    return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** A stream source claims the feed for the socket that set it; any other source ends the claim. */
export function applyMicActionResult(
  action: string,
  params: Record<string, unknown> | undefined,
  result: { exitCode: number; stdout?: string },
  owner: symbol | null,
): void {
  if (result.exitCode !== 0 || typeof params?.udid !== "string") return;
  if (action !== "mic.enable" && action !== "mic.switch" && action !== "mic.disable") return;
  if (action === "mic.disable" || params.source !== "stream") {
    closeMicAudioStream(params.udid);
  } else if (owner) {
    claimMicAudioStream(params.udid, owner, parseStreamSelection(result.stdout));
  } else {
    // The action succeeded in selecting a new stream after its socket closed; clear any prior
    // viewer's stale claim so it cannot keep pushing into the newly selected stream.
    closeMicAudioStream(params.udid);
  }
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
  if (
    !ownsMicAudioStream(key, owner) ||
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
  stream ??= openStream(key, sampleRate) ?? undefined;
  if (!stream) return false;

  if (!stream.ready || stream.draining || stream.pending.length > 0) {
    enqueue(stream, pcm);
    return true;
  }
  return writeChunkToSocket(stream, pcm);
}

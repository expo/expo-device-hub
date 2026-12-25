import { existsSync } from "fs";
import net from "net";

import { debugCamera } from "../../debug";
import { cameraHelperSocketFile } from "./helper";
import { cameraActionStreamSelection } from "./stream-selection";

const HANDSHAKE_TIMEOUT_MS = 3_000;
const IDLE_TIMEOUT_MS = 10_000;
const MAX_HANDSHAKE_BYTES = 4096;
const DRAIN_LOG_INTERVAL_MS = 5_000;
export const MAX_CAMERA_FRAME_BYTES = 8 * 1024 * 1024;

interface FrameStream {
  udid: string;
  socket: net.Socket;
  ready: boolean;
  draining: boolean;
  drainDrops: number;
  lastDrainLogAt: number;
  idle: ReturnType<typeof setTimeout>;
  handshake: ReturnType<typeof setTimeout>;
}

const streams = new Map<string, FrameStream>();
interface Claim {
  owner: symbol;
  // The helper's ID for the stream selection that made this claim. Other processes can select
  // the stream again, so the helper refuses a reconnect that names an older selection.
  selection?: number;
}
const claims = new Map<string, Claim>();
// Stops a reconnect on every frame once the helper has left the stream source.
const refused = new Set<string>();

function drop(stream: FrameStream, reason?: string): void {
  if (streams.get(stream.udid) === stream) {
    streams.delete(stream.udid);
    if (reason)
      debugCamera(
        "frame stream %s closed (%s, drainDrops=%d)",
        stream.udid,
        reason,
        stream.drainDrops,
      );
  }
  clearTimeout(stream.idle);
  clearTimeout(stream.handshake);
  stream.socket.destroy();
}

function openStream(udid: string): FrameStream | null {
  const socketPath = cameraHelperSocketFile(udid);
  if (!existsSync(socketPath)) {
    debugCamera("frame stream %s: helper socket missing (%s)", udid, socketPath);
    return null;
  }

  debugCamera("frame stream %s: connecting to %s", udid, socketPath);
  const socket = net.createConnection(socketPath);
  const stream: FrameStream = {
    udid,
    socket,
    ready: false,
    draining: false,
    drainDrops: 0,
    lastDrainLogAt: 0,
    idle: setTimeout(() => drop(stream, "idle-timeout"), IDLE_TIMEOUT_MS),
    handshake: setTimeout(() => drop(stream, "handshake-timeout"), HANDSHAKE_TIMEOUT_MS),
  };
  stream.idle.unref();
  stream.handshake.unref();
  streams.set(udid, stream);

  const claim = claims.get(udid);
  socket.once("connect", () => {
    const selection = claim?.selection;
    socket.write(`${JSON.stringify({ action: "frames", ...(selection ? { selection } : {}) })}\n`);
  });
  let handshake = Buffer.alloc(0);
  const refuse = (reason: string) => {
    refused.add(udid);
    if (claims.get(udid) === claim) claims.delete(udid);
    drop(stream, reason);
  };
  socket.on("data", (chunk: Buffer) => {
    if (stream.ready) return;
    if (handshake.length + chunk.length > MAX_HANDSHAKE_BYTES) {
      drop(stream, "handshake-too-large");
      return;
    }
    handshake = Buffer.concat([handshake, chunk]);
    const newline = handshake.indexOf(10);
    if (newline < 0) return;
    let reply: unknown;
    try {
      reply = JSON.parse(handshake.toString("utf8", 0, newline));
    } catch {
      // A reply that is not JSON does not come from a helper that will accept frames later.
      refuse("handshake-invalid-json");
      return;
    }
    if (reply && typeof reply === "object" && "ok" in reply && reply.ok === true) {
      clearTimeout(stream.handshake);
      handshake = Buffer.alloc(0);
      stream.ready = true;
      debugCamera("frame stream %s: handshake ready", udid);
    } else {
      const err =
        reply && typeof reply === "object" && "error" in reply && typeof reply.error === "string"
          ? reply.error
          : "helper-refused";
      refuse(`handshake-refused:${err}`);
    }
  });
  socket.on("drain", () => {
    stream.draining = false;
  });
  socket.on("error", (error: NodeJS.ErrnoException) => {
    // A helper that crashed leaves its socket file behind with nobody listening.
    if (
      !stream.ready &&
      (error.code === "ECONNREFUSED" || error.code === "ENOENT" || error.code === "ENOTSOCK")
    )
      refused.add(udid);
    drop(stream, `socket-error:${error.code ?? error.message}`);
  });
  socket.on("close", () => drop(stream, "socket-close"));
  return stream;
}

export function claimCameraFrameStream(udid: string, owner: symbol, selection?: number): void {
  const key = udid.toUpperCase();
  const replaced = claims.has(key) && claims.get(key)?.owner !== owner;
  closeCameraFrameStream(key);
  refused.delete(key);
  claims.set(key, { owner, selection });
  debugCamera("frame stream %s: claimed%s", key, replaced ? " (replaced prior owner)" : "");
}

function streamSelection(stdout: string | undefined): number | undefined {
  try {
    const value = (JSON.parse(stdout ?? "") as { streamSelection?: unknown }).streamSelection;
    return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** A stream source claims the feed for the socket that set it; any other source ends the claim. */
export function applyCameraActionResult(
  action: string,
  params: Record<string, unknown> | undefined,
  result: { exitCode: number; stdout?: string },
  owner: symbol | null,
): void {
  if (result.exitCode !== 0 || typeof params?.udid !== "string") return;
  if (
    action !== "camera.enable" &&
    action !== "camera.inject" &&
    action !== "camera.switch" &&
    action !== "camera.disable" &&
    action !== "camera.stopWebcam"
  )
    return;
  const udid = params.udid.toUpperCase();
  if (action === "camera.stopWebcam" || action === "camera.disable" || params.source !== "stream") {
    closeCameraFrameStream(udid);
  } else if (owner) {
    claimCameraFrameStream(
      udid,
      owner,
      cameraActionStreamSelection(result) ?? streamSelection(result.stdout),
    );
  }
}

/** The helper is gone or refused the stream. A full socket is only a temporary drop. */
export function cameraFrameStreamLost(udid: string): boolean {
  const key = udid.toUpperCase();
  return refused.has(key) || !existsSync(cameraHelperSocketFile(key));
}

export function closeCameraFrameStream(udid: string, owner?: symbol): void {
  const key = udid.toUpperCase();
  if (owner !== undefined && claims.get(key)?.owner !== owner) return;
  const hadClaim = claims.delete(key);
  const stream = streams.get(key);
  if (stream) drop(stream, "released");
  else if (hadClaim) debugCamera("frame stream %s: claim released", key);
}

export function closeCameraFrameStreams(owner: symbol): void {
  for (const [udid, claim] of claims) {
    if (claim.owner === owner) closeCameraFrameStream(udid, owner);
  }
}

export function ownsCameraFrameStream(udid: string, owner: symbol): boolean {
  return claims.get(udid.toUpperCase())?.owner === owner;
}

export function writeCameraFrame(udid: string, frame: Buffer, owner: symbol): boolean {
  const key = udid.toUpperCase();
  if (
    !ownsCameraFrameStream(key, owner) ||
    frame.length === 0 ||
    frame.length > MAX_CAMERA_FRAME_BYTES
  )
    return false;
  if (refused.has(key)) return false;
  const stream = streams.get(key) ?? openStream(key);
  if (!stream) return false;

  // Keep at most one frame in the socket's write queue. A helper that stops reading idles out.
  if (!stream.ready || stream.draining) {
    if (stream.draining) {
      stream.drainDrops += 1;
      const now = Date.now();
      if (now - stream.lastDrainLogAt >= DRAIN_LOG_INTERVAL_MS) {
        stream.lastDrainLogAt = now;
        debugCamera(
          "frame stream %s: dropping frames while draining (total=%d)",
          udid,
          stream.drainDrops,
        );
      }
    }
    return false;
  }
  if (typeof stream.idle.refresh === "function") {
    stream.idle.refresh();
  } else {
    clearTimeout(stream.idle);
    stream.idle = setTimeout(() => drop(stream, "idle-timeout"), IDLE_TIMEOUT_MS);
    stream.idle.unref();
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(frame.length, 0);
  stream.socket.cork();
  stream.socket.write(header);
  stream.draining = !stream.socket.write(frame);
  stream.socket.uncork();
  return true;
}

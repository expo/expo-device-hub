// GPC1 capture socket protocol (consumer side).
// @ref LLP 0031#socket-protocol — record and command meanings
export const HEADER_BYTES = 32;
export const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;
export const FLAGS = Object.freeze({
  frame: 0,
  keyFrame: 1,
  hello: 2,
  configured: 3,
  resized: 4,
  /**
   * Capture unavailable: every consumer slot is in use (protocol 4) or the role is owned
   * (protocol 3); legacy agents sent it on replacement. The agent closes the socket next.
   */
  replaced: 5,
});

/** The smallest longest-edge cap that the agent accepts; 0 means the native size. */
export const MIN_MAX_SIZE = 16;

/** Splits a byte stream into GPC1 records. Throws on malformed input. */
export class RecordReader {
  #pending = Buffer.alloc(0);

  /** @param {(record: {pts: bigint, flags: number, width: number, height: number, fps: number, payload: Buffer}) => void} onRecord */
  constructor(onRecord) {
    this.onRecord = onRecord;
  }

  push(chunk) {
    if (this.#pending.length + chunk.length > MAX_PAYLOAD_BYTES * 2)
      throw new Error("capture stream receive buffer exceeded its limit");
    this.#pending = this.#pending.length ? Buffer.concat([this.#pending, chunk]) : chunk;
    while (this.#pending.length >= HEADER_BYTES) {
      const buffer = this.#pending;
      if (buffer.toString("ascii", 0, 4) !== "GPC1")
        throw new Error("invalid capture stream magic");
      const length = buffer.readUInt32BE(4);
      if (length > MAX_PAYLOAD_BYTES) throw new Error("capture stream record is too large");
      if (buffer.length < HEADER_BYTES + length) return;
      const record = {
        pts: buffer.readBigUInt64BE(8),
        flags: buffer.readUInt32BE(16),
        width: buffer.readUInt32BE(20),
        height: buffer.readUInt32BE(24),
        fps: buffer.readUInt32BE(28),
        payload: buffer.subarray(HEADER_BYTES, HEADER_BYTES + length),
      };
      this.#pending = buffer.subarray(HEADER_BYTES + length);
      this.onRecord(record);
    }
  }
}

/** The 'S' command: longest stream edge (0 = native), FPS, and bit rate. */
export function settingsCommand({ maxSize = 0, fps = 60, bitRate = 12_000_000 } = {}) {
  for (const [name, value, min, max] of [
    ["maxSize", maxSize, 0, 4096],
    ["fps", fps, 1, 120],
    ["bitRate", bitRate, 100_000, 50_000_000],
  ]) {
    if (!Number.isInteger(value) || value < min || value > max)
      throw new RangeError(`${name} must be an integer from ${min} to ${max}`);
  }
  if (maxSize > 0 && maxSize < MIN_MAX_SIZE)
    throw new RangeError(`maxSize must be 0 or at least ${MIN_MAX_SIZE}`);
  const command = Buffer.alloc(13);
  command[0] = 0x53; // S
  command.writeUInt32BE(maxSize, 1);
  command.writeUInt32BE(fps, 5);
  command.writeUInt32BE(bitRate, 9);
  return command;
}

export const KEY_FRAME_COMMAND = Buffer.from("K");

/** The first hello "protocol" value whose agent accepts the 'R' command. */
export const ROTATION_PROTOCOL = 2;

/** The 'R' command: Android's display rotation, 0 to 3 (Surface.ROTATION_0 to ROTATION_270). */
export function rotationCommand(rotation) {
  if (!Number.isInteger(rotation) || rotation < 0 || rotation > 3)
    throw new RangeError("rotation must be an integer from 0 to 3");
  const command = Buffer.alloc(5);
  command[0] = 0x52; // R
  command.writeUInt32BE(rotation, 1);
  return command;
}

/** The first hello "protocol" value whose agent serves a stream and a recording consumer. */
export const ROLE_PROTOCOL = 3;

/**
 * The first hello "protocol" value whose agent serves several consumers of each role, each with
 * its own encoder, up to hello's "maxConsumers".
 */
export const MULTI_CONSUMER_PROTOCOL = 4;

/** Consumer roles. Protocol 3 serves one consumer of each role; protocol 4 serves several. */
export const ROLES = Object.freeze({ stream: 0, recording: 1 });

/**
 * The 'U' command: the consumer's role. It comes before the first 'S', which assigns it; a
 * consumer without it is a stream consumer.
 */
export function roleCommand(role) {
  const value = typeof role === "string" ? ROLES[role] : role;
  if (value !== ROLES.stream && value !== ROLES.recording)
    throw new RangeError("role must be stream (0) or recording (1)");
  const command = Buffer.alloc(5);
  command[0] = 0x55; // U
  command.writeUInt32BE(value, 1);
  return command;
}

/**
 * The 'C' command: the recording's fixed canvas. The agent places every frame on it, centered,
 * scaled down only when it does not fit. Both edges are even, from 2 to 4096.
 */
export function canvasCommand({ width, height }) {
  for (const [name, value] of [
    ["width", width],
    ["height", height],
  ]) {
    if (!Number.isInteger(value) || value < 2 || value > 4096 || value % 2 !== 0)
      throw new RangeError(`canvas ${name} must be an even integer from 2 to 4096`);
  }
  const command = Buffer.alloc(9);
  command[0] = 0x43; // C
  command.writeUInt32BE(width, 1);
  command.writeUInt32BE(height, 5);
  return command;
}

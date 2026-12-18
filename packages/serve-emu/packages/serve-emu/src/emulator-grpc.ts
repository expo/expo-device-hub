import http2 from "node:http2";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isEmulatorSerial, parseEmulatorSerial } from "./device-capabilities.ts";
import { execText, type ExecResult } from "./exec.ts";

/** Minimal dependency-free client for Android Emulator's control gRPC API. */

export type GrpcEndpoint = {
  port: number;
  token: string | null;
  avdName: string | null;
};

const MAX_GRPC_MESSAGE_BYTES = 64 * 1024 * 1024;
// Allow several full RGB frames in flight without a 64 KiB flow-control cycle
// for each chunk. Cooperative reads yield after a bounded amount of work.
const GRPC_RECEIVE_WINDOW_BYTES = 8 * 1024 * 1024;
const MAX_PROTO_VARINT_BYTES = 10;
const CONTROLLER_PREFIX = "/android.emulation.control.EmulatorController/";
const VIRTUAL_SCENE_PREFIX = "/android.emulation.control.incubating.VirtualSceneService/";
const UNARY_TIMEOUT_MS = 5_000;
const STREAM_INACTIVITY_TIMEOUT_MS = 10_000;
const GOAWAY_DRAIN_TIMEOUT_MS = 5_000;

export const GRPC_STATUS_UNIMPLEMENTED = 12;

export class EmulatorGrpcError extends Error {
  readonly method: string;
  readonly grpcStatus: number;
  readonly grpcMessage: string;

  constructor(method: string, grpcStatus: string, grpcMessage: string) {
    super(`${method}: grpc-status ${grpcStatus}${grpcMessage ? ` (${grpcMessage})` : ""}`);
    this.name = "EmulatorGrpcError";
    this.method = method;
    this.grpcStatus = /^\d+$/.test(grpcStatus) ? Number(grpcStatus) : Number.NaN;
    this.grpcMessage = grpcMessage;
  }
}

function abortReason(signal: AbortSignal, fallback: string): Error {
  return signal.reason instanceof Error ? signal.reason : new DOMException(fallback, "AbortError");
}

function throwIfAborted(signal: AbortSignal | undefined, fallback: string) {
  if (signal?.aborted) throw abortReason(signal, fallback);
}

function discoveryDirs(): string[] {
  const home = homedir();
  const dirs = [
    join(home, "Library", "Caches", "TemporaryItems", "avd", "running"),
    join(tmpdir(), "avd", "running"),
    join(home, ".android", "avd", "running"),
  ];
  if (process.env.XDG_RUNTIME_DIR) {
    dirs.push(join(process.env.XDG_RUNTIME_DIR, "avd", "running"));
  }
  if (process.env.LOCALAPPDATA) {
    dirs.push(join(process.env.LOCALAPPDATA, "Temp", "avd", "running"));
  }
  return [...new Set(dirs)];
}

export type EmulatorGrpcDiscoveryDependencies = {
  discoveryDirs?(): string[];
  readDirectory?(directory: string): string[];
  processIsAlive?(file: string): boolean;
  readText?(path: string): string;
  modifiedMs?(path: string): number;
  portIsReachable?(port: number, signal?: AbortSignal): Promise<boolean>;
  pickAvailablePort?(signal?: AbortSignal): Promise<number>;
  runAdb?: typeof execText;
  readAvdName?(serial: string, signal?: AbortSignal): Promise<string | null>;
  wait?(ms: number, signal?: AbortSignal): Promise<void>;
  warn?(message: string): void;
};

function discoveryProcessIsAlive(file: string): boolean {
  const match = file.match(/^pid_(\d+)(?:_info)?\.ini$/);
  if (!match) return false;
  const pid = Number(match[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

type EmulatorDiscoveryEntry = {
  pid: string;
  values: Map<string, string>;
  modifiedMs: number;
};

function findEmulatorDiscoveryEntries(
  serial: string,
  dependencies: Pick<
    EmulatorGrpcDiscoveryDependencies,
    "discoveryDirs" | "readDirectory" | "processIsAlive" | "readText" | "modifiedMs"
  > = {},
): EmulatorDiscoveryEntry[] {
  const parsedSerial = parseEmulatorSerial(serial);
  if (!parsedSerial) return [];
  const directories = dependencies.discoveryDirs ?? discoveryDirs;
  const readDirectory = dependencies.readDirectory ?? readdirSync;
  const processIsAlive = dependencies.processIsAlive ?? discoveryProcessIsAlive;
  const readText = dependencies.readText ?? ((path: string) => readFileSync(path, "utf8"));
  const readModifiedMs = dependencies.modifiedMs ?? ((path: string) => statSync(path).mtimeMs);
  const entries: EmulatorDiscoveryEntry[] = [];
  for (const dir of directories()) {
    let files: string[];
    try {
      files = readDirectory(dir).filter((file) => /^pid_\d+(?:_info)?\.ini$/.test(file));
    } catch {
      continue;
    }
    for (const file of files) {
      if (!processIsAlive(file)) continue;
      const pidMatch = file.match(/^pid_(\d+)(?:_info)?\.ini$/);
      if (!pidMatch) continue;
      const path = join(dir, file);
      let text: string;
      try {
        text = readText(path);
      } catch {
        continue;
      }
      const values = new Map<string, string>();
      for (const line of text.split("\n")) {
        const separator = line.indexOf("=");
        if (separator <= 0) continue;
        values.set(line.slice(0, separator).trim(), line.slice(separator + 1).trim());
      }
      if (values.get("port.serial") !== parsedSerial.consolePort) continue;
      let modifiedMs = 0;
      try {
        modifiedMs = readModifiedMs(path);
      } catch {}
      entries.push({ pid: pidMatch[1]!, values, modifiedMs });
    }
  }
  entries.sort((left, right) => right.modifiedMs - left.modifiedMs);
  return entries;
}

/**
 * Return a cheap, process-scoped identity for the local Android Emulator bound
 * to `serial`'s console port by inspecting live `pid_<PID>.ini` discovery files
 * on disk (no adb call). The identity uses the OS PID and AVD path/name (never
 * `grpc.port` or file mtime, which change if gRPC is activated later).
 * @ref LLP 0030#feed-engine-rules — rule 13: external restart detection via local pid_<PID>.ini identity
 */
export function findEmulatorInstanceId(
  serial: string,
  dependencies: Pick<
    EmulatorGrpcDiscoveryDependencies,
    "discoveryDirs" | "readDirectory" | "processIsAlive" | "readText" | "modifiedMs"
  > = {},
): string | null {
  const entry = findEmulatorDiscoveryEntries(serial, dependencies)[0];
  if (!entry) return null;
  const avd =
    entry.values.get("avd.dir") || entry.values.get("avd.id") || entry.values.get("avd.name") || "";
  return `pid:${entry.pid}:${avd}`;
}

/**
 * Return the AVD directory (`avd.dir`) from the local `pid_<PID>.ini` discovery
 * file bound to `serial`'s console port (zero adb calls), or `null` if absent.
 */
export function findEmulatorAvdDir(
  serial: string,
  dependencies: Pick<
    EmulatorGrpcDiscoveryDependencies,
    "discoveryDirs" | "readDirectory" | "processIsAlive" | "readText" | "modifiedMs"
  > = {},
): string | null {
  for (const entry of findEmulatorDiscoveryEntries(serial, dependencies)) {
    const dir = entry.values.get("avd.dir");
    if (dir) return dir;
  }
  return null;
}

export function findEmulatorGrpcEndpoint(
  serial: string,
  dependencies: EmulatorGrpcDiscoveryDependencies = {},
): GrpcEndpoint | null {
  for (const entry of findEmulatorDiscoveryEntries(serial, dependencies)) {
    const port = Number(entry.values.get("grpc.port"));
    if (!Number.isInteger(port) || port <= 0 || port > 65_535) continue;
    return {
      port,
      token: entry.values.get("grpc.token") || null,
      avdName: entry.values.get("avd.name") || null,
    };
  }
  return null;
}

/**
 * Identifies the running emulator process behind `serial` using its stable
 * process-scoped identity (`pid:<PID>:<avd>`). Returns null when no live
 * discovery file exists.
 */
export function findEmulatorBootIdentity(
  serial: string,
  dependencies: EmulatorGrpcDiscoveryDependencies = {},
): string | null {
  return findEmulatorInstanceId(serial, dependencies);
}

async function portIsReachable(
  port: number,
  signal?: AbortSignal,
  timeoutMs = 300,
): Promise<boolean> {
  throwIfAborted(signal, "emulator gRPC discovery aborted");
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (reachable: boolean, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      if (error) reject(error);
      else resolve(reachable);
    };
    const onAbort = () => finish(false, abortReason(signal!, "emulator gRPC discovery aborted"));
    const timer = setTimeout(() => finish(false), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

function pickAvailablePort(signal?: AbortSignal): Promise<number> {
  throwIfAborted(signal, "emulator gRPC discovery aborted");
  return new Promise((resolve, reject) => {
    const server = createServer();
    const onAbort = () => {
      server.close();
      reject(abortReason(signal!, "emulator gRPC discovery aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        signal?.removeEventListener("abort", onAbort);
        reject(new Error("could not allocate a local gRPC port"));
        return;
      }
      const port = address.port;
      server.close((error) => {
        signal?.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve(port);
      });
    });
  });
}

function commandDetail(result: ExecResult<string>): string {
  return (
    result.stderr.trim() ||
    result.stdout.trim() ||
    result.error?.message ||
    `adb exited with ${result.status ?? "no status"}`
  );
}

async function runningAvdName(serial: string, signal?: AbortSignal): Promise<string | null> {
  const result = await execText("adb", ["-s", serial, "emu", "avd", "name"], {
    timeout: 5_000,
    signal,
    lane: "interactive",
  });
  if (result.status !== 0) return null;
  return (
    result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line && line !== "OK" && !line.startsWith("KO:")) ?? null
  );
}

export function parseEmulatorGrpcPort(output: string): number | null {
  const value = Number(
    output.match(/["']?port["']?\s*:\s*["']?(\d+)/i)?.[1] ?? output.match(/\bport\s+(\d+)/i)?.[1],
  );
  return Number.isInteger(value) && value > 0 && value <= 65_535 ? value : null;
}

/** Find or explicitly activate the gRPC endpoint for a running emulator. */
export async function ensureEmulatorGrpcEndpoint(
  serial: string,
  signal?: AbortSignal,
  dependencies: EmulatorGrpcDiscoveryDependencies = {},
): Promise<GrpcEndpoint> {
  if (!isEmulatorSerial(serial)) {
    throw new Error(`gRPC screenshot streaming requires an emulator; received ${serial}`);
  }
  const checkPort = dependencies.portIsReachable ?? portIsReachable;
  const allocatePort = dependencies.pickAvailablePort ?? pickAvailablePort;
  const runAdb = dependencies.runAdb ?? execText;
  const readAvdName = dependencies.readAvdName ?? runningAvdName;
  const wait =
    dependencies.wait ??
    ((ms: number, waitSignal?: AbortSignal) => sleep(ms, undefined, { signal: waitSignal }));
  const warn = dependencies.warn ?? console.warn;
  const useEndpoint = (endpoint: GrpcEndpoint): GrpcEndpoint => {
    if (!endpoint.token) {
      warn(
        `serve-emu warning: emulator gRPC endpoint for ${serial} has no bearer token; grpc-screenshot will use this explicitly selected local endpoint without authentication`,
      );
    }
    return endpoint;
  };
  throwIfAborted(signal, "emulator gRPC discovery aborted");
  const discovered = findEmulatorGrpcEndpoint(serial, dependencies);
  if (discovered && (await checkPort(discovered.port, signal))) {
    return useEndpoint(discovered);
  }

  let lastError = discovered
    ? `discovered gRPC port ${discovered.port} is not reachable`
    : "no live emulator gRPC discovery file";
  for (let attempt = 0; attempt < 5; attempt++) {
    throwIfAborted(signal, "emulator gRPC discovery aborted");
    const port = await allocatePort(signal);
    const result = await runAdb("adb", ["-s", serial, "emu", "grpc", String(port)], {
      timeout: 5_000,
      signal,
      lane: "interactive",
    });
    const output = `${result.stdout}\n${result.stderr}`.trim();
    if (result.status !== 0 || output.includes("KO:")) {
      lastError = commandDetail(result);
      continue;
    }

    const reportedPort = parseEmulatorGrpcPort(output);
    for (let probe = 0; probe < 40; probe++) {
      throwIfAborted(signal, "emulator gRPC discovery aborted");
      const activated = findEmulatorGrpcEndpoint(serial, dependencies);
      if (activated && (await checkPort(activated.port, signal))) {
        return useEndpoint(activated);
      }
      const activePort = reportedPort ?? port;
      if (probe === 39 && (await checkPort(activePort, signal))) {
        return useEndpoint({
          port: activePort,
          token: null,
          avdName: await readAvdName(serial, signal),
        });
      }
      await wait(50, signal);
    }
    lastError = "emulator accepted the gRPC command, but no usable endpoint became reachable";
  }
  throw new Error(`could not enable the emulator gRPC endpoint for ${serial}: ${lastError}`);
}

function writeVarint(output: number[], value: number | bigint): void {
  let remaining = BigInt(value);
  if (remaining < 0n) throw new Error("protobuf varints must be non-negative");
  while (remaining > 0x7fn) {
    output.push(Number(remaining & 0x7fn) | 0x80);
    remaining >>= 7n;
  }
  output.push(Number(remaining));
}

function varintField(output: number[], fieldNo: number, value: number): void {
  if (!value) return;
  writeVarint(output, (fieldNo << 3) | 0);
  writeVarint(output, value);
}

function lenField(output: number[], fieldNo: number, bytes: number[] | Buffer): void {
  if (!bytes.length) return;
  writeVarint(output, (fieldNo << 3) | 2);
  writeVarint(output, bytes.length);
  for (const byte of bytes) output.push(byte);
}

function messageField(output: number[], fieldNo: number, bytes: number[] | Buffer): void {
  writeVarint(output, (fieldNo << 3) | 2);
  writeVarint(output, bytes.length);
  for (const byte of bytes) output.push(byte);
}

function stringField(output: number[], fieldNo: number, value: string): void {
  if (value) lenField(output, fieldNo, Buffer.from(value, "utf8"));
}

type ProtoField =
  | { fieldNo: number; wire: 0; varint: bigint }
  | { fieldNo: number; wire: 1; fixed64: bigint }
  | { fieldNo: number; wire: 2; bytes: Buffer }
  | { fieldNo: number; wire: 5; fixed32: number };

function readVarint(buffer: Buffer, start: number): [bigint, number] {
  let offset = start;
  let shift = 0n;
  let value = 0n;
  for (let count = 0; count < MAX_PROTO_VARINT_BYTES; count++) {
    const byte = buffer[offset++];
    if (byte === undefined) throw new Error("truncated protobuf varint");
    value |= BigInt(byte & 0x7f) << shift;
    if (!(byte & 0x80)) return [value, offset];
    shift += 7n;
  }
  throw new Error("protobuf varint exceeds 10 bytes");
}

function* protoFields(buffer: Buffer): Generator<ProtoField> {
  let offset = 0;
  while (offset < buffer.length) {
    let tag: bigint;
    [tag, offset] = readVarint(buffer, offset);
    const fieldNo = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (!Number.isSafeInteger(fieldNo) || fieldNo <= 0) {
      throw new Error(`invalid protobuf field number ${fieldNo}`);
    }
    if (wire === 0) {
      let value: bigint;
      [value, offset] = readVarint(buffer, offset);
      yield { fieldNo, wire, varint: value };
    } else if (wire === 2) {
      let rawLength: bigint;
      [rawLength, offset] = readVarint(buffer, offset);
      if (rawLength > BigInt(MAX_GRPC_MESSAGE_BYTES)) {
        throw new Error("protobuf field exceeds message limit");
      }
      const length = Number(rawLength);
      const end = offset + length;
      if (!Number.isSafeInteger(end) || end > buffer.length) {
        throw new Error("truncated protobuf length-delimited field");
      }
      yield { fieldNo, wire, bytes: buffer.subarray(offset, end) };
      offset = end;
    } else if (wire === 5) {
      if (offset + 4 > buffer.length) {
        throw new Error("truncated protobuf fixed32 field");
      }
      yield { fieldNo, wire, fixed32: buffer.readUInt32LE(offset) };
      offset += 4;
    } else if (wire === 1) {
      if (offset + 8 > buffer.length) {
        throw new Error("truncated protobuf fixed64 field");
      }
      yield { fieldNo, wire, fixed64: buffer.readBigUInt64LE(offset) };
      offset += 8;
    } else {
      throw new Error(`unsupported protobuf wire type ${wire}`);
    }
  }
}

/** `PhysicalModelValue.PhysicalType.HINGE_ANGLE0` in the emulator's controller proto. */
export const PHYSICAL_MODEL_HINGE_ANGLE0 = 10;

/** `PhysicalModelValue.State` values other than OK: the emulator has no such sensor running. */
const PHYSICAL_MODEL_UNAVAILABLE = new Set([-3, -2, -1]);

/**
 * The floats of a `PhysicalModelValue`, or null when its status says that the emulator has no
 * such sensor or has disabled it on this profile.
 */
export function decodePhysicalModelValue(buffer: Buffer): number[] | null {
  let status = 0;
  const data: number[] = [];
  for (const field of protoFields(buffer)) {
    if (field.fieldNo === 2 && field.wire === 0) {
      status = Number(BigInt.asIntN(32, field.varint));
    } else if (field.fieldNo === 3 && field.wire === 2) {
      for (const value of protoFields(field.bytes)) {
        // ParameterValue.data is packed; an unpacked float is valid protobuf as well.
        if (value.fieldNo !== 1) continue;
        if (value.wire === 2) {
          if (value.bytes.length % 4 !== 0) throw new Error("truncated packed float field");
          for (let offset = 0; offset < value.bytes.length; offset += 4) {
            data.push(value.bytes.readFloatLE(offset));
          }
        } else if (value.wire === 5) {
          const bytes = Buffer.alloc(4);
          bytes.writeUInt32LE(value.fixed32);
          data.push(bytes.readFloatLE(0));
        }
      }
    }
  }
  if (PHYSICAL_MODEL_UNAVAILABLE.has(status)) return null;
  if (status !== 0) throw new Error(`physical model status ${status}`);
  return data;
}

/** `Posture.PostureValue` names, by value, as `FoldPosture` names them. */
const NOTIFIED_POSTURES = [null, "closed", "half_opened", "opened", "flipped", "tent"] as const;

export type NotifiedPosture = Exclude<(typeof NOTIFIED_POSTURES)[number], null>;

/** The posture of a `Notification`, or null for another notification or an unknown posture. */
export function decodePostureNotification(buffer: Buffer): NotifiedPosture | null {
  for (const field of protoFields(buffer)) {
    if (field.fieldNo !== 4 || field.wire !== 2) continue;
    for (const value of protoFields(field.bytes)) {
      if (value.fieldNo === 3 && value.wire === 0) {
        return NOTIFIED_POSTURES[Number(value.varint)] ?? null;
      }
    }
    // A posture message without a value is POSTURE_UNKNOWN.
    return null;
  }
  return null;
}

export const IMG_FORMAT_PNG = 0;
export const IMG_FORMAT_RGBA8888 = 1;
export const IMG_FORMAT_RGB888 = 2;
export const IMAGE_TRANSPORT_UNSPECIFIED = 0;
export const IMAGE_TRANSPORT_MMAP = 1;

export type ImageTransportRequest = {
  channel: typeof IMAGE_TRANSPORT_UNSPECIFIED | typeof IMAGE_TRANSPORT_MMAP;
  handle?: string;
};

export type ImageFormatRequest = {
  format: number;
  width?: number;
  height?: number;
  transport?: ImageTransportRequest;
};

function encodeImageTransport(request: ImageTransportRequest): Buffer {
  if (request.channel !== IMAGE_TRANSPORT_UNSPECIFIED && request.channel !== IMAGE_TRANSPORT_MMAP) {
    throw new RangeError(`unsupported image transport channel ${request.channel}`);
  }
  if (request.channel === IMAGE_TRANSPORT_MMAP) {
    if (!request.handle?.startsWith("file:///")) {
      throw new Error("MMAP image transport requires a file:/// handle");
    }
  }
  const output: number[] = [];
  varintField(output, 1, request.channel);
  stringField(output, 2, request.handle ?? "");
  return Buffer.from(output);
}

export function encodeImageFormat(request: ImageFormatRequest): Buffer {
  const output: number[] = [];
  varintField(output, 1, request.format);
  varintField(output, 3, request.width ?? 0);
  varintField(output, 4, request.height ?? 0);
  if (request.transport) {
    lenField(output, 6, encodeImageTransport(request.transport));
  }
  return Buffer.from(output);
}

export type EmuImage = {
  width: number;
  height: number;
  format: number;
  rotation: number;
  image: Buffer;
  seq: number;
  timestampUs: bigint;
};

export function decodeEmulatorImage(buffer: Buffer): EmuImage {
  if (buffer.length > MAX_GRPC_MESSAGE_BYTES) {
    throw new Error("emulator image exceeds gRPC message limit");
  }
  const image: EmuImage = {
    width: 0,
    height: 0,
    format: 0,
    rotation: 0,
    image: Buffer.alloc(0),
    seq: 0,
    timestampUs: 0n,
  };
  for (const field of protoFields(buffer)) {
    if (field.fieldNo === 1 && field.wire === 2) {
      for (const sub of protoFields(field.bytes)) {
        if (sub.fieldNo === 1 && sub.wire === 0) {
          image.format = Number(sub.varint);
        } else if (sub.fieldNo === 3 && sub.wire === 0) {
          image.width = Number(sub.varint);
        } else if (sub.fieldNo === 4 && sub.wire === 0) {
          image.height = Number(sub.varint);
        } else if (sub.fieldNo === 2 && sub.wire === 2) {
          for (const rotation of protoFields(sub.bytes)) {
            if (rotation.fieldNo === 1 && rotation.wire === 0) {
              image.rotation = Number(rotation.varint);
            }
          }
        }
      }
    } else if (field.fieldNo === 4 && field.wire === 2) {
      image.image = field.bytes;
    } else if (field.fieldNo === 5 && field.wire === 0) {
      image.seq = Number(field.varint);
    } else if (field.fieldNo === 6 && field.wire === 0) {
      image.timestampUs = field.varint;
    }
  }
  if (
    !Number.isSafeInteger(image.width) ||
    !Number.isSafeInteger(image.height) ||
    image.width < 0 ||
    image.height < 0 ||
    image.width > 16_384 ||
    image.height > 16_384
  ) {
    throw new Error(`invalid emulator image size ${image.width}x${image.height}`);
  }
  return image;
}

export type TouchPoint = {
  x: number;
  y: number;
  identifier: number;
  pressure: number;
};

export function encodeTouchEvent(touches: TouchPoint[]): Buffer {
  const output: number[] = [];
  for (const point of touches) {
    const touch: number[] = [];
    varintField(touch, 1, Math.max(0, Math.round(point.x)));
    varintField(touch, 2, Math.max(0, Math.round(point.y)));
    varintField(touch, 3, point.identifier);
    varintField(touch, 4, point.pressure);
    // A repeated message is present even when every scalar has its protobuf
    // default. In particular, pressure=0 releases pointer 0 at pixel 0,0.
    messageField(output, 1, touch);
  }
  return Buffer.from(output);
}

export type KeyboardEventRequest = {
  key?: string;
  text?: string;
  evdev?: number;
  eventType?: "down" | "up" | "press";
};

const KEY_EVENT_TYPE = {
  down: 0,
  up: 1,
  press: 2,
} as const;

export function encodeKeyboardEvent(request: KeyboardEventRequest): Buffer {
  const output: number[] = [];
  if (request.evdev !== undefined) {
    varintField(output, 1, 1);
    varintField(output, 2, KEY_EVENT_TYPE[request.eventType ?? "press"]);
    varintField(output, 3, request.evdev);
    return Buffer.from(output);
  }
  if (request.text === undefined) {
    varintField(output, 2, KEY_EVENT_TYPE[request.eventType ?? "press"]);
  }
  stringField(output, 4, request.key ?? "");
  stringField(output, 5, request.text ?? "");
  return Buffer.from(output);
}

/** `AudioFormat.SampleFormat`, `Channels`, and `DeliveryMode` in the emulator's controller proto. */
const AUDIO_SAMPLE_FORMAT = { u8: 0, s16: 1 } as const;
const AUDIO_CHANNELS = { mono: 0, stereo: 1 } as const;
const AUDIO_DELIVERY_MODE = { blocking: 0, realtime: 1 } as const;

/** The emulator rejects a sampling rate above 48 kHz with INVALID_ARGUMENT. */
const MAX_AUDIO_SAMPLING_RATE = 48_000;

/**
 * The largest `AudioPacket.audio` that serve-emu sends: 100 ms of 48 kHz stereo 16-bit audio.
 * The emulator buffers about 300 ms and rejects a larger packet with INVALID_ARGUMENT.
 */
export const MAX_AUDIO_PACKET_BYTES = 19_200;

export type AudioFormatRequest = {
  /** Hz, 1 to {@link MAX_AUDIO_SAMPLING_RATE}. */
  samplingRate: number;
  channels: keyof typeof AUDIO_CHANNELS;
  sampleFormat: keyof typeof AUDIO_SAMPLE_FORMAT;
  /**
   * `realtime` (`MODE_REAL_TIME`): the emulator never blocks, and the client paces the audio.
   * `blocking` (`MODE_UNSPECIFIED`): the emulator pulls packets, and the call blocks while
   * nothing records.
   */
  mode: keyof typeof AUDIO_DELIVERY_MODE;
};

export type AudioPacketRequest = {
  /** Only the format of the first packet in a call is used by the emulator. */
  format?: AudioFormatRequest;
  /** Unix epoch in microseconds when the audio was captured. */
  timestampUs?: bigint;
  /** Samples in the format of the call. */
  audio: Buffer;
};

function validateAudioFormat(format: AudioFormatRequest): void {
  if (
    !Number.isInteger(format.samplingRate) ||
    format.samplingRate <= 0 ||
    format.samplingRate > MAX_AUDIO_SAMPLING_RATE
  ) {
    throw new RangeError(
      `audio samplingRate must be an integer from 1 to ${MAX_AUDIO_SAMPLING_RATE}`,
    );
  }
  if (!Object.hasOwn(AUDIO_CHANNELS, format.channels)) {
    throw new RangeError(`unsupported audio channels ${String(format.channels)}`);
  }
  if (!Object.hasOwn(AUDIO_SAMPLE_FORMAT, format.sampleFormat)) {
    throw new RangeError(`unsupported audio sample format ${String(format.sampleFormat)}`);
  }
  if (!Object.hasOwn(AUDIO_DELIVERY_MODE, format.mode)) {
    throw new RangeError(`unsupported audio delivery mode ${String(format.mode)}`);
  }
}

/** Bytes in one sample frame (all channels) of `format`. */
export function audioFrameBytes(format: AudioFormatRequest): number {
  return (format.sampleFormat === "s16" ? 2 : 1) * (format.channels === "stereo" ? 2 : 1);
}

export function encodeAudioFormat(format: AudioFormatRequest): Buffer {
  validateAudioFormat(format);
  const output: number[] = [];
  varintField(output, 1, format.samplingRate);
  varintField(output, 2, AUDIO_CHANNELS[format.channels]);
  varintField(output, 3, AUDIO_SAMPLE_FORMAT[format.sampleFormat]);
  varintField(output, 4, AUDIO_DELIVERY_MODE[format.mode]);
  return Buffer.from(output);
}

export function encodeAudioPacket(packet: AudioPacketRequest): Buffer {
  if (packet.audio.length > MAX_AUDIO_PACKET_BYTES) {
    throw new RangeError(
      `audio packet of ${packet.audio.length} bytes exceeds ${MAX_AUDIO_PACKET_BYTES}`,
    );
  }
  const header: number[] = [];
  // A present format with only default values still selects 44.1 kHz mono U8, blocking.
  if (packet.format) messageField(header, 1, encodeAudioFormat(packet.format));
  if (packet.timestampUs) {
    writeVarint(header, (2 << 3) | 0);
    writeVarint(header, packet.timestampUs);
  }
  if (!packet.audio.length) return Buffer.from(header);
  writeVarint(header, (3 << 3) | 2);
  writeVarint(header, packet.audio.length);
  return Buffer.concat([Buffer.from(header), packet.audio]);
}

/** A client-streaming `injectAudio` call. Create it with {@link EmulatorGrpcClient.injectAudio}. */
export type AudioInjectionStream = {
  /**
   * Sends one packet of samples in the call's format. The first packet also carries the format.
   * Resolves when HTTP/2 accepts the bytes, so a caller that awaits each write cannot buffer
   * without bound. Rejects after the call ended.
   */
  write(audio: Buffer): Promise<void>;
  /** Half-closes the call and resolves with {@link done}. */
  end(): Promise<void>;
  /**
   * Settles when the call ends: resolves on grpc-status 0, rejects on another status, a
   * transport error, or an abort.
   */
  readonly done: Promise<void>;
};

const EMPTY_GRPC_FRAME = Buffer.from([0, 0, 0, 0, 0]);
const MAX_RELOAD_RESPONSE_BYTES = 1024;

/**
 * Encode `android.emulation.control.incubating.ReloadEnvironmentRequest`
 * (`{ string environment_config = 1; }`).
 */
export function encodeReloadEnvironmentRequest(environmentConfig: string): Buffer {
  const output: number[] = [];
  stringField(output, 1, environmentConfig);
  return Buffer.from(output);
}

/**
 * Single-buffer gRPC frame encoder for `ReloadEnvironmentRequest`
 * (`5-byte gRPC header + tag 0x0a + varint length + UTF-8 config`).
 */
function frameReloadEnvironmentRequest(environmentConfig: string): Buffer {
  const byteLen = Buffer.byteLength(environmentConfig, "utf8");
  if (byteLen === 0) return EMPTY_GRPC_FRAME;
  let varintLen = 1;
  let remaining = byteLen;
  while (remaining > 0x7f) {
    varintLen += 1;
    remaining >>>= 7;
  }
  const protoLen = 1 + varintLen + byteLen;
  const framed = Buffer.allocUnsafe(5 + protoLen);
  framed[0] = 0;
  framed.writeUInt32BE(protoLen, 1);
  framed[5] = 0x0a;
  let offset = 6;
  remaining = byteLen;
  while (remaining > 0x7f) {
    framed[offset++] = (remaining & 0x7f) | 0x80;
    remaining >>>= 7;
  }
  framed[offset++] = remaining;
  framed.write(environmentConfig, offset, byteLen, "utf8");
  return framed;
}

function decodeGrpcMessage(raw: string): string {
  if (!raw) return "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Decode `android.emulation.control.incubating.ReloadEnvironmentResponse`
 * (`{ bool success = 1; }`).
 */
export function decodeReloadEnvironmentResponse(buffer: Buffer): boolean {
  let success = false;
  for (const field of protoFields(buffer)) {
    if (field.fieldNo === 1 && field.wire === 0) {
      success = field.varint !== 0n;
    }
  }
  return success;
}

function grpcFrame(message: Buffer): Buffer {
  const output = Buffer.allocUnsafe(5 + message.length);
  output.writeUInt8(0, 0);
  output.writeUInt32BE(message.length, 1);
  message.copy(output, 5);
  return output;
}

class GrpcFrameError extends Error {}

export class GrpcMessageParser {
  readonly #maxMessageBytes: number;
  readonly #onMessage: (message: Buffer) => void;
  readonly #header = Buffer.allocUnsafe(5);
  #headerBytes = 0;
  #message: Buffer | null = null;
  #messageBytes = 0;

  constructor(maxMessageBytes: number, onMessage: (message: Buffer) => void) {
    if (!Number.isInteger(maxMessageBytes) || maxMessageBytes < 0) {
      throw new RangeError("maxMessageBytes must be a non-negative integer");
    }
    this.#maxMessageBytes = Math.min(maxMessageBytes, MAX_GRPC_MESSAGE_BYTES);
    this.#onMessage = onMessage;
  }

  push(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length) {
      if (this.#message === null) {
        const copyBytes = Math.min(5 - this.#headerBytes, chunk.length - offset);
        chunk.copy(this.#header, this.#headerBytes, offset, offset + copyBytes);
        this.#headerBytes += copyBytes;
        offset += copyBytes;
        if (this.#headerBytes < 5) continue;

        if (this.#header[0] !== 0) {
          throw new GrpcFrameError("compressed gRPC frames are unsupported");
        }
        const length = this.#header.readUInt32BE(1);
        if (length > this.#maxMessageBytes) {
          throw new GrpcFrameError(
            `gRPC message ${length} exceeds ${this.#maxMessageBytes} byte limit`,
          );
        }
        this.#headerBytes = 0;
        this.#message = Buffer.allocUnsafe(length);
        this.#messageBytes = 0;
        if (length === 0) this.#emitMessage();
        continue;
      }

      const copyBytes = Math.min(this.#message.length - this.#messageBytes, chunk.length - offset);
      chunk.copy(this.#message, this.#messageBytes, offset, offset + copyBytes);
      this.#messageBytes += copyBytes;
      offset += copyBytes;
      if (this.#messageBytes === this.#message.length) this.#emitMessage();
    }
  }

  #emitMessage(): void {
    const message = this.#message!;
    this.#message = null;
    this.#messageBytes = 0;
    this.#onMessage(message);
  }
}

export type GrpcMessagePacingClock = {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
};

type PausableGrpcStream = {
  pause(): void;
  resume(): void;
};

/** Yield receive work between bounded batches, independently of FFmpeg. */
export class GrpcReadScheduler {
  readonly #stream: PausableGrpcStream;
  readonly #consume: (chunk: Buffer) => void;
  readonly #onError: (error: unknown) => void;
  readonly #batchBytes: number;
  #remainingBytes: number;
  #pending: Buffer | null = null;
  #immediate: ReturnType<typeof setImmediate> | null = null;
  #paused = false;
  #closed = false;
  #onFinish: (() => void) | null = null;

  constructor(options: {
    stream: PausableGrpcStream;
    consume(chunk: Buffer): void;
    onError(error: unknown): void;
    batchBytes?: number;
  }) {
    // Match an I/O-sized quantum: a full RGB frame per turn can still starve
    // pipe progress when an unrestricted source stays continuously readable.
    this.#batchBytes = options.batchBytes ?? 64 * 1024;
    if (!Number.isSafeInteger(this.#batchBytes) || this.#batchBytes <= 0) {
      throw new RangeError("batchBytes must be a positive safe integer");
    }
    this.#remainingBytes = this.#batchBytes;
    this.#stream = options.stream;
    this.#consume = options.consume;
    this.#onError = options.onError;
  }

  push(chunk: Buffer): void {
    if (this.#closed || chunk.length === 0) return;
    try {
      // pause() prevents another data event until the retained suffix is read.
      if (this.#pending) throw new Error("gRPC source emitted data while paused");
      const bytes = Math.min(chunk.length, this.#remainingBytes);
      this.#remainingBytes -= bytes;
      this.#consume(chunk.subarray(0, bytes));
      if (this.#closed) return;
      if (bytes < chunk.length) this.#pending = chunk.subarray(bytes);
      if (this.#remainingBytes === 0) {
        this.#paused = true;
        this.#stream.pause();
      }
      if (!this.#immediate) {
        this.#immediate = setImmediate(() => this.#continue());
      }
    } catch (error) {
      this.close();
      this.#onError(error);
    }
  }

  finish(callback: () => void): void {
    if (this.#closed) return;
    if (this.#pending) this.#onFinish = callback;
    else callback();
  }

  close(): void {
    this.#closed = true;
    if (this.#immediate) clearImmediate(this.#immediate);
    this.#immediate = null;
    this.#pending = null;
    this.#onFinish = null;
  }

  #continue(): void {
    this.#immediate = null;
    if (this.#closed) return;
    this.#remainingBytes = this.#batchBytes;
    const pending = this.#pending;
    this.#pending = null;
    if (pending) this.push(pending);
    if (this.#closed) return;
    if (this.#onFinish && !this.#pending) {
      const finish = this.#onFinish;
      this.#onFinish = null;
      finish();
    } else if (this.#paused && this.#remainingBytes > 0) {
      this.#paused = false;
      this.#stream.resume();
    }
  }
}

export type GrpcMessagePacingEvent = "received" | "emitted" | "coalesced";

export type GrpcMessagePacingDetail = {
  /** Protobuf body size, excluding the five-byte gRPC frame prefix. */
  messageBytes: number;
  /** Time retained by the client pacer before emission or replacement. */
  pacingDelayMs: number;
};

export type GrpcImageDecodeEvent = {
  messageBytes: number;
  decodeMs: number;
};

const SYSTEM_PACING_CLOCK: GrpcMessagePacingClock = {
  now: () => performance.now(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Applies transport backpressure between streamed gRPC messages. The parser
 * consumes the current chunk but retains only its newest pending raw message,
 * so a burst cannot trigger multiple expensive decodes in one frame slot.
 */
export class GrpcMessagePacer {
  readonly #stream: PausableGrpcStream;
  readonly #parser: GrpcMessageParser;
  readonly #messageIntervalMs: number;
  readonly #onMessage: (message: Buffer, receivedAtMs: number) => void;
  readonly #onPacingEvent:
    | ((event: GrpcMessagePacingEvent, detail: GrpcMessagePacingDetail) => void)
    | undefined;
  readonly #onError: (error: Error) => void;
  readonly #clock: GrpcMessagePacingClock;
  readonly #signal: AbortSignal | undefined;
  readonly #onAbort = () => this.close();
  #pendingMessage: {
    message: Buffer;
    receivedAtMs: number;
    receivedAtMonotonicMs: number;
  } | null = null;
  #timer: unknown = null;
  #nextMessageAt: number | null = null;
  #paused = false;
  #closed = false;

  constructor(options: {
    stream: PausableGrpcStream;
    maxMessageBytes: number;
    messageIntervalMs: number;
    onMessage: (message: Buffer, receivedAtMs: number) => void;
    onPacingEvent?: (event: GrpcMessagePacingEvent, detail: GrpcMessagePacingDetail) => void;
    onError: (error: Error) => void;
    signal?: AbortSignal;
    clock?: GrpcMessagePacingClock;
  }) {
    if (!Number.isFinite(options.messageIntervalMs) || options.messageIntervalMs <= 0) {
      throw new RangeError("messageIntervalMs must be a positive number");
    }
    this.#stream = options.stream;
    this.#parser = new GrpcMessageParser(options.maxMessageBytes, (message) =>
      this.#handleMessage(message),
    );
    this.#messageIntervalMs = options.messageIntervalMs;
    this.#onMessage = options.onMessage;
    this.#onPacingEvent = options.onPacingEvent;
    this.#onError = options.onError;
    this.#clock = options.clock ?? SYSTEM_PACING_CLOCK;
    this.#signal = options.signal;
    if (options.signal?.aborted) this.#closed = true;
    else options.signal?.addEventListener("abort", this.#onAbort, { once: true });
  }

  push(chunk: Buffer): void {
    if (this.#closed || chunk.length === 0) return;
    try {
      this.#parser.push(chunk);
    } catch (error) {
      this.#fail(error);
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer !== null) this.#clock.clearTimeout(this.#timer);
    this.#timer = null;
    this.#pendingMessage = null;
    this.#signal?.removeEventListener("abort", this.#onAbort);
  }

  #handleMessage(message: Buffer): void {
    if (this.#closed) return;
    const received = {
      message,
      receivedAtMs: Date.now(),
      receivedAtMonotonicMs: this.#clock.now(),
    };
    this.#onPacingEvent?.("received", {
      messageBytes: message.length,
      pacingDelayMs: 0,
    });
    if (this.#paused) {
      // A data chunk may already contain several frames when pause() takes
      // effect. Keep only the newest raw protobuf and decode it next slot.
      if (this.#pendingMessage) {
        this.#onPacingEvent?.("coalesced", {
          messageBytes: this.#pendingMessage.message.length,
          pacingDelayMs: Math.max(
            0,
            this.#clock.now() - this.#pendingMessage.receivedAtMonotonicMs,
          ),
        });
      }
      this.#pendingMessage = received;
      return;
    }
    this.#emitMessage(received);
  }

  #emitMessage(received: {
    message: Buffer;
    receivedAtMs: number;
    receivedAtMonotonicMs: number;
  }): void {
    if (!this.#paused) {
      this.#paused = true;
      this.#stream.pause();
    }
    const now = this.#clock.now();
    this.#nextMessageAt = Math.max(
      (this.#nextMessageAt ?? now) + this.#messageIntervalMs,
      now + this.#messageIntervalMs,
    );
    this.#onPacingEvent?.("emitted", {
      messageBytes: received.message.length,
      pacingDelayMs: Math.max(0, now - received.receivedAtMonotonicMs),
    });
    this.#onMessage(received.message, received.receivedAtMs);
    this.#scheduleNextSlot();
  }

  #scheduleNextSlot(): void {
    this.#timer = this.#clock.setTimeout(
      () => this.#onNextSlot(),
      Math.max(0, this.#nextMessageAt! - this.#clock.now()),
    );
    if (typeof this.#timer === "object" && this.#timer !== null && "unref" in this.#timer) {
      (this.#timer as { unref(): void }).unref();
    }
  }

  #onNextSlot(): void {
    this.#timer = null;
    if (this.#closed) return;
    try {
      if (this.#pendingMessage) {
        const message = this.#pendingMessage;
        this.#pendingMessage = null;
        this.#emitMessage(message);
        return;
      }
      this.#paused = false;
      this.#stream.resume();
    } catch (error) {
      this.#fail(error);
    }
  }

  #fail(error: unknown): void {
    if (this.#closed) return;
    const cause = error instanceof Error ? error : new Error(String(error));
    this.close();
    this.#onError(cause);
  }
}

type RequestOptions = {
  onMessage?: (message: Buffer, receivedAtMs: number) => void;
  onPacingEvent?: (event: GrpcMessagePacingEvent, detail: GrpcMessagePacingDetail) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxMessageBytes?: number;
  messageIntervalMs?: number;
  inactivityTimeoutMs?: number;
  onInactivity?: () => Promise<void>;
};

export type EmulatorGrpcClientOptions = {
  unaryTimeoutMs?: number;
  streamInactivityTimeoutMs?: number;
  goawayDrainTimeoutMs?: number;
  connect?: (authority: string, options?: http2.ClientSessionOptions) => http2.ClientHttp2Session;
};

export type GrpcScreenshotImageSource = "stream" | "probe";

function positiveTimeout(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive number`);
  }
  return value;
}

type PendingReload = {
  stream: http2.ClientHttp2Stream;
  deadlineMs: number;
  timeoutMs: number;
  cancel: (error: Error) => void;
};

export class EmulatorGrpcClient {
  readonly #session: http2.ClientHttp2Session;
  readonly #endpoint: GrpcEndpoint;
  readonly #unaryTimeoutMs: number;
  readonly #streamInactivityTimeoutMs: number;
  readonly #goawayDrainTimeoutMs: number;
  readonly #errorListeners = new Set<(error: Error) => void>();
  readonly #reloadHeaders: http2.OutgoingHttpHeaders;
  readonly #activeStreams = new Map<http2.ClientHttp2Stream, (error: Error) => void>();
  /**
   * Streams exempt from the graceful `GOAWAY(NO_ERROR)` drain deadline (e.g.
   * `injectAudio`, whose idle teardown breaks microphone recording until reboot
   * per LLP 0026). They are still cancelled on explicit `close()`, transport
   * termination, non-zero `GOAWAY`, or unaccepted `GOAWAY(NO_ERROR)`.
   */
  readonly #drainExemptStreams = new Set<http2.ClientHttp2Stream>();
  readonly #finishingStreams = new Set<(error: Error) => void>();
  readonly #pendingReloads = new Set<PendingReload>();
  #reloadDeadlineTimer: ReturnType<typeof setInterval> | null = null;
  #drainTimer: ReturnType<typeof setTimeout> | null = null;
  #drainError: Error | null = null;
  #draining = false;
  #closed = false;

  constructor(endpoint: GrpcEndpoint, options: EmulatorGrpcClientOptions = {}) {
    this.#endpoint = endpoint;
    this.#unaryTimeoutMs = positiveTimeout(
      options.unaryTimeoutMs ?? UNARY_TIMEOUT_MS,
      "unaryTimeoutMs",
    );
    this.#streamInactivityTimeoutMs = positiveTimeout(
      options.streamInactivityTimeoutMs ?? STREAM_INACTIVITY_TIMEOUT_MS,
      "streamInactivityTimeoutMs",
    );
    this.#goawayDrainTimeoutMs = positiveTimeout(
      options.goawayDrainTimeoutMs ?? GOAWAY_DRAIN_TIMEOUT_MS,
      "goawayDrainTimeoutMs",
    );
    this.#reloadHeaders = {
      ":method": "POST",
      ":path": `${VIRTUAL_SCENE_PREFIX}reloadEnvironment`,
      "content-type": "application/grpc",
      te: "trailers",
    };
    if (endpoint.token) {
      this.#reloadHeaders.authorization = `Bearer ${endpoint.token}`;
    }
    const connect = options.connect ?? http2.connect;
    this.#session = connect(`http://127.0.0.1:${endpoint.port}`, {
      settings: { initialWindowSize: GRPC_RECEIVE_WINDOW_BYTES },
    });
    this.#session.once("connect", () => {
      if (!this.#closed) {
        this.#session.setLocalWindowSize(GRPC_RECEIVE_WINDOW_BYTES);
      }
    });
    this.#session.on("error", (error: Error) => {
      this.#handleSessionTerminated(error);
    });
    this.#session.on("goaway", (errorCode: number, lastStreamID: number) => {
      this.#handleGoaway(errorCode, lastStreamID);
    });
    this.#session.on("close", () => {
      this.#handleSessionTerminated(this.#drainError ?? new Error("emulator gRPC session closed"));
    });
  }

  #unavailableError(): Error | null {
    if (this.#closed) {
      return new Error("emulator gRPC client is closed");
    }
    if (this.#draining) {
      return this.#drainError ?? new Error("emulator gRPC session is draining");
    }
    if (this.#session.closed || this.#session.destroyed) {
      return new Error("emulator gRPC client is closed");
    }
    return null;
  }

  #finishDrainIfIdle(): void {
    if (
      !this.#draining ||
      this.#closed ||
      this.#activeStreams.size > 0 ||
      this.#finishingStreams.size > 0
    ) {
      return;
    }
    this.#handleSessionTerminated(
      this.#drainError ?? new Error("emulator gRPC session drained after GOAWAY"),
    );
  }

  #handleGoaway(errorCode: number, lastStreamID: number): void {
    if (this.#closed) return;
    const error = new Error(`emulator gRPC session received GOAWAY (code ${errorCode})`);
    if (errorCode !== http2.constants.NGHTTP2_NO_ERROR) {
      this.#handleSessionTerminated(error);
      return;
    }
    this.#draining = true;
    this.#drainError ??= error;
    const drainError = this.#drainError;
    for (const [stream, cancel] of [...this.#activeStreams.entries()]) {
      if (stream.id === undefined || stream.id > lastStreamID) {
        cancel(drainError);
      }
    }
    if (this.#closed) return;
    if (this.#activeStreams.size === 0 && this.#finishingStreams.size === 0) {
      this.#handleSessionTerminated(drainError);
      return;
    }
    const hasDrainBoundedStreams =
      this.#finishingStreams.size > 0 ||
      [...this.#activeStreams.keys()].some((stream) => !this.#drainExemptStreams.has(stream));
    if (hasDrainBoundedStreams && this.#drainTimer === null) {
      this.#drainTimer = setTimeout(() => {
        this.#drainTimer = null;
        for (const [stream, cancel] of [...this.#activeStreams.entries()]) {
          if (!this.#drainExemptStreams.has(stream)) {
            cancel(drainError);
          }
        }
        if (!this.#closed && this.#activeStreams.size === 0) {
          this.#handleSessionTerminated(drainError);
        }
      }, this.#goawayDrainTimeoutMs);
      this.#drainTimer.unref?.();
    }
  }

  #handleSessionTerminated(error: Error): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#draining = false;
    this.#drainError = null;
    if (this.#drainTimer !== null) {
      clearTimeout(this.#drainTimer);
      this.#drainTimer = null;
    }
    if (this.#reloadDeadlineTimer !== null) {
      clearInterval(this.#reloadDeadlineTimer);
      this.#reloadDeadlineTimer = null;
    }
    if (this.#activeStreams.size > 0) {
      for (const cancel of [...this.#activeStreams.values()]) {
        cancel(error);
      }
      this.#activeStreams.clear();
    }
    this.#drainExemptStreams.clear();
    this.#pendingReloads.clear();
    const listeners = Array.from(this.#errorListeners);
    this.#errorListeners.clear();
    try {
      this.#session.destroy();
    } catch {}
    for (const listener of listeners) {
      try {
        listener(error);
      } catch {}
    }
  }

  onSessionError(listener: (error: Error) => void): () => void {
    this.#errorListeners.add(listener);
    return () => this.#errorListeners.delete(listener);
  }

  #headers(method: string): http2.OutgoingHttpHeaders {
    const headers: http2.OutgoingHttpHeaders = {
      ":method": "POST",
      ":path": CONTROLLER_PREFIX + method,
      "content-type": "application/grpc",
      te: "trailers",
    };
    if (this.#endpoint.token) {
      headers.authorization = `Bearer ${this.#endpoint.token}`;
    }
    return headers;
  }

  #request(method: string, message: Buffer, options: RequestOptions = {}): Promise<Buffer[]> {
    return new Promise((resolve, reject) => {
      const unavailableError = this.#unavailableError();
      if (unavailableError) {
        reject(unavailableError);
        return;
      }
      if (options.signal?.aborted) {
        reject(abortReason(options.signal, `${method} aborted`));
        return;
      }
      let stream: http2.ClientHttp2Stream;
      try {
        stream = this.#session.request(this.#headers(method));
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      const messages: Buffer[] = [];
      const maxMessageBytes = Math.min(
        options.maxMessageBytes ?? MAX_GRPC_MESSAGE_BYTES,
        MAX_GRPC_MESSAGE_BYTES,
      );
      let grpcStatus: string | null = null;
      let grpcMessage = "";
      let httpStatus: string | null = null;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let inactivityTimer: ReturnType<typeof setTimeout> | null = null;
      let activityGeneration = 0;
      let pacer: GrpcMessagePacer | null = null;
      let readScheduler: GrpcReadScheduler | null = null;

      const settle = (error?: Error) => {
        if (settled) return;
        settled = true;
        const wasActive = this.#activeStreams.delete(stream);
        const wasFinishing = this.#finishingStreams.delete(cancel);
        if (timer) clearTimeout(timer);
        if (inactivityTimer) clearTimeout(inactivityTimer);
        pacer?.close();
        readScheduler?.close();
        options.signal?.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve(messages);
        if (wasActive || wasFinishing) {
          this.#finishDrainIfIdle();
        }
      };
      const cancel = (error: Error) => {
        settle(error);
        try {
          stream.close(http2.constants.NGHTTP2_CANCEL);
        } catch {}
      };
      this.#activeStreams.set(stream, cancel);
      const resetInactivityTimer = () => {
        if (!options.inactivityTimeoutMs || settled) return;
        if (inactivityTimer) clearTimeout(inactivityTimer);
        const generation = ++activityGeneration;
        inactivityTimer = setTimeout(() => {
          inactivityTimer = null;
          void (async () => {
            try {
              if (!options.onInactivity) {
                throw new Error("no health probe is configured");
              }
              await options.onInactivity();
              if (!settled && generation === activityGeneration) {
                resetInactivityTimer();
              }
            } catch (error) {
              if (settled || generation !== activityGeneration) return;
              const detail = error instanceof Error ? error.message : String(error);
              settle(
                new Error(
                  `${method}: no decoded message received for ${options.inactivityTimeoutMs}ms; health probe failed: ${detail}`,
                ),
              );
              stream.close(http2.constants.NGHTTP2_CANCEL);
            }
          })();
        }, options.inactivityTimeoutMs);
        inactivityTimer.unref?.();
      };
      const onMessage = (body: Buffer, receivedAtMs = Date.now()) => {
        if (settled) return;
        if (options.onMessage) options.onMessage(body, receivedAtMs);
        else messages.push(body);
        resetInactivityTimer();
      };
      const parser = options.messageIntervalMs
        ? null
        : new GrpcMessageParser(maxMessageBytes, (body) => {
            const receivedAtMs = Date.now();
            const detail = { messageBytes: body.length, pacingDelayMs: 0 };
            options.onPacingEvent?.("received", detail);
            options.onPacingEvent?.("emitted", detail);
            onMessage(body, receivedAtMs);
          });
      const onAbort = () => {
        settle(abortReason(options.signal!, `${method} aborted`));
        try {
          stream.close(http2.constants.NGHTTP2_CANCEL);
        } catch {}
      };
      const takeStatus = (values: Record<string, unknown>) => {
        if (values[":status"] !== undefined) {
          const rawHttp = Array.isArray(values[":status"])
            ? values[":status"][0]
            : values[":status"];
          if (rawHttp !== undefined) httpStatus = String(rawHttp);
        }
        const rawStatus = Array.isArray(values["grpc-status"])
          ? values["grpc-status"][0]
          : values["grpc-status"];
        if (rawStatus === undefined) return;
        grpcStatus = String(rawStatus);
        const rawMsg = Array.isArray(values["grpc-message"])
          ? values["grpc-message"][0]
          : values["grpc-message"];
        grpcMessage = decodeGrpcMessage(rawMsg !== undefined ? String(rawMsg) : "");
      };
      const cancelForFrameError = (error: unknown) => {
        const cause = error instanceof Error ? error : new Error(String(error));
        settle(cause instanceof GrpcFrameError ? new Error(`${method}: ${cause.message}`) : cause);
        stream.close(http2.constants.NGHTTP2_CANCEL);
      };
      if (options.messageIntervalMs) {
        pacer = new GrpcMessagePacer({
          stream,
          maxMessageBytes,
          messageIntervalMs: options.messageIntervalMs,
          onMessage,
          onPacingEvent: options.onPacingEvent,
          onError: cancelForFrameError,
          signal: options.signal,
        });
      } else if (options.onMessage) {
        readScheduler = new GrpcReadScheduler({
          stream,
          consume: (chunk) => parser!.push(chunk),
          onError: cancelForFrameError,
        });
      }

      stream.on("response", (values) => takeStatus(values as Record<string, unknown>));
      stream.on("trailers", (values) => takeStatus(values as Record<string, unknown>));
      stream.on("data", (chunk: Buffer) => {
        if (settled) return;
        try {
          if (pacer) pacer.push(chunk);
          else if (readScheduler) readScheduler.push(chunk);
          else parser!.push(chunk);
        } catch (error) {
          cancelForFrameError(error);
        }
      });
      stream.on("error", (error: Error) => {
        if (!settled) settle(new Error(`${method}: ${error.message}`));
      });
      stream.on("close", () => {
        if (settled) return;
        if (grpcStatus !== null && grpcStatus !== "0") {
          settle(new EmulatorGrpcError(method, grpcStatus, grpcMessage));
          return;
        }
        if (stream.rstCode && stream.rstCode !== http2.constants.NGHTTP2_NO_ERROR) {
          settle(new Error(`${method}: stream reset (rstCode ${stream.rstCode})`));
          return;
        }
        if (grpcStatus === "0") {
          if (readScheduler) {
            this.#activeStreams.delete(stream);
            this.#finishingStreams.add(cancel);
            readScheduler.finish(() => settle());
          } else {
            settle();
          }
        } else {
          const statusNote = httpStatus !== null ? ` (HTTP ${httpStatus})` : "";
          settle(new Error(`${method}: stream closed without grpc status${statusNote}`));
        }
      });
      if (options.timeoutMs) {
        timer = setTimeout(() => {
          settle(new Error(`${method}: timed out after ${options.timeoutMs}ms`));
          stream.close(http2.constants.NGHTTP2_CANCEL);
        }, options.timeoutMs);
      }
      options.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        stream.end(grpcFrame(message));
      } catch (error) {
        settle(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async getScreenshot(format: ImageFormatRequest, signal?: AbortSignal): Promise<EmuImage> {
    const [message] = await this.#request("getScreenshot", encodeImageFormat(format), {
      timeoutMs: this.#unaryTimeoutMs,
      signal,
    });
    if (!message) throw new Error("getScreenshot returned no image");
    return decodeEmulatorImage(message);
  }

  async streamScreenshot(
    format: ImageFormatRequest,
    onImage: (image: EmuImage, source: GrpcScreenshotImageSource, receivedAtMs: number) => void,
    signal: AbortSignal,
    options: {
      maxFps?: number;
      onPacingEvent?: (event: GrpcMessagePacingEvent, detail: GrpcMessagePacingDetail) => void;
      onDecode?: (event: GrpcImageDecodeEvent) => void;
    } = {},
  ): Promise<void> {
    let streamedImageGeneration = 0;
    const messageIntervalMs = options.maxFps === undefined ? undefined : 1_000 / options.maxFps;
    if (
      messageIntervalMs !== undefined &&
      (!Number.isFinite(messageIntervalMs) || messageIntervalMs <= 0)
    ) {
      throw new RangeError("maxFps must be a positive number");
    }
    try {
      await this.#request("streamScreenshot", encodeImageFormat(format), {
        signal,
        messageIntervalMs,
        inactivityTimeoutMs: this.#streamInactivityTimeoutMs,
        onInactivity: async () => {
          // Static emulator displays may legitimately stop producing stream
          // notifications. A bounded unary capture distinguishes that from a
          // dead endpoint and also refreshes the frame while the stream is idle.
          const generation = streamedImageGeneration;
          const image = await this.getScreenshot(format, signal);
          if (generation === streamedImageGeneration && !signal.aborted) {
            onImage(image, "probe", Date.now());
          }
        },
        onPacingEvent: options.onPacingEvent,
        onMessage: (message, receivedAtMs) => {
          streamedImageGeneration++;
          const startedAt = performance.now();
          const image = decodeEmulatorImage(message);
          options.onDecode?.({
            messageBytes: message.length,
            decodeMs: Math.max(0, performance.now() - startedAt),
          });
          onImage(image, "stream", receivedAtMs);
        },
      });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }

  async sendTouch(touches: TouchPoint[], signal?: AbortSignal): Promise<void> {
    await this.#request("sendTouch", encodeTouchEvent(touches), {
      timeoutMs: this.#unaryTimeoutMs,
      signal,
      maxMessageBytes: 1024,
    });
  }

  async sendKey(event: KeyboardEventRequest, signal?: AbortSignal): Promise<void> {
    await this.#request("sendKey", encodeKeyboardEvent(event), {
      timeoutMs: this.#unaryTimeoutMs,
      signal,
      maxMessageBytes: 1024,
    });
  }

  async sendEvdevKeyPress(keyCode: number, signal?: AbortSignal): Promise<void> {
    if (!Number.isInteger(keyCode) || keyCode <= 0) {
      throw new Error(`invalid evdev keycode ${keyCode}`);
    }
    await this.sendKey({ evdev: keyCode }, signal);
  }

  /**
   * One physical model value, such as `PHYSICAL_MODEL_HINGE_ANGLE0`'s degrees. Null when the
   * emulator has no such sensor, or has disabled it on this profile.
   */
  async getPhysicalModel(target: number, signal?: AbortSignal): Promise<number[] | null> {
    const request: number[] = [];
    varintField(request, 1, target);
    const [message] = await this.#request("getPhysicalModel", Buffer.from(request), {
      timeoutMs: this.#unaryTimeoutMs,
      signal,
      maxMessageBytes: 1024,
    });
    if (!message) throw new Error("getPhysicalModel returned no value");
    return decodePhysicalModelValue(message);
  }

  /**
   * Calls `onPosture` for each posture change that the emulator pushes, until `signal` aborts.
   * The emulator pushes a change of its own posture model only; it has no hinge angle stream.
   */
  async streamPostures(
    onPosture: (posture: NotifiedPosture) => void,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      await this.#request("streamNotification", Buffer.alloc(0), {
        signal,
        maxMessageBytes: 64 * 1024,
        onMessage: (message) => {
          const posture = decodePostureNotification(message);
          if (posture) onPosture(posture);
        },
      });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }

  /**
   * Opens a client-streaming `injectAudio` call into the emulator's microphone. The call has no
   * timeout: it stays open until {@link AudioInjectionStream.end}, an abort, or an error.
   *
   * The emulator honors only the format of the first packet, and it fails the call with
   * FAILED_PRECONDITION while another call injects audio. Rules for when to open and close the
   * call are the caller's job (LLP 0026, Android rules).
   */
  injectAudio(format: AudioFormatRequest, signal?: AbortSignal): AudioInjectionStream {
    validateAudioFormat(format);
    const method = "injectAudio";
    const unavailableError = this.#unavailableError();
    if (unavailableError) throw unavailableError;
    throwIfAborted(signal, `${method} aborted`);
    const frameBytes = audioFrameBytes(format);
    const stream = this.#session.request(this.#headers(method));
    let grpcStatus: string | null = null;
    let grpcMessage = "";
    let ended = false;
    let settled = false;
    let firstPacket = true;
    let resolveDone!: () => void;
    let rejectDone!: (error: Error) => void;
    const done = new Promise<void>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    // A caller that only awaits write() or end() must not leave an unhandled rejection.
    done.catch(() => {});
    const drainWaiters = new Set<() => void>();
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      const wasActive = this.#activeStreams.delete(stream);
      this.#drainExemptStreams.delete(stream);
      signal?.removeEventListener("abort", onAbort);
      for (const wake of drainWaiters) wake();
      drainWaiters.clear();
      if (error) rejectDone(error);
      else resolveDone();
      if (wasActive) {
        this.#finishDrainIfIdle();
      }
    };
    const cancelStream = (error: Error) => {
      try {
        stream.close(http2.constants.NGHTTP2_CANCEL);
      } catch {}
      settle(error);
    };
    this.#activeStreams.set(stream, cancelStream);
    // @ref LLP 0026#android — do not cancel an accepted idle injectAudio call on graceful GOAWAY drain deadline
    this.#drainExemptStreams.add(stream);
    const onAbort = () => {
      cancelStream(abortReason(signal!, `${method} aborted`));
    };
    const takeStatus = (values: Record<string, unknown>) => {
      if (values["grpc-status"] === undefined) return;
      grpcStatus = String(values["grpc-status"]);
      try {
        grpcMessage = decodeURIComponent(String(values["grpc-message"] ?? ""));
      } catch {
        grpcMessage = String(values["grpc-message"] ?? "");
      }
    };
    const settleFromStatus = () => {
      if (grpcStatus === "0") settle();
      else if (grpcStatus !== null) {
        settle(
          new Error(
            `${method}: grpc-status ${grpcStatus}${grpcMessage ? ` (${grpcMessage})` : ""}`,
          ),
        );
      } else settle(new Error(`${method}: stream closed without grpc status`));
    };
    const finishResponse = () => {
      settleFromStatus();
      if (!ended) {
        ended = true;
        try {
          if (!stream.closed && !stream.destroyed) {
            if (grpcStatus === "0") stream.end();
            else stream.close(http2.constants.NGHTTP2_CANCEL);
          }
        } catch {}
      }
    };
    stream.on("response", (values) => takeStatus(values as Record<string, unknown>));
    stream.on("trailers", (values) => {
      takeStatus(values as Record<string, unknown>);
      if (grpcStatus !== null) finishResponse();
    });
    // The response is google.protobuf.Empty. Read it so that flow control never stalls.
    stream.on("data", () => {});
    stream.on("end", () => {
      if (grpcStatus !== null) {
        finishResponse();
        return;
      }
      queueMicrotask(() => {
        if (!settled) finishResponse();
      });
    });
    stream.on("drain", () => {
      for (const wake of drainWaiters) wake();
      drainWaiters.clear();
    });
    stream.on("error", (error: Error) => settle(new Error(`${method}: ${error.message}`)));
    stream.on("close", settleFromStatus);
    signal?.addEventListener("abort", onAbort, { once: true });

    const closedError = () =>
      new Error(`${method}: ${settled ? "call has ended" : "end() was called"}`);
    return {
      done,
      write: async (audio: Buffer) => {
        if (ended || settled) throw closedError();
        if (audio.length % frameBytes !== 0) {
          throw new RangeError(
            `audio packet of ${audio.length} bytes is not a whole number of ${frameBytes}-byte frames`,
          );
        }
        const message = encodeAudioPacket({
          // The emulator honors only the first packet's format, so send it once.
          format: firstPacket ? format : undefined,
          audio,
        });
        firstPacket = false;
        if (stream.write(grpcFrame(message))) return;
        await new Promise<void>((resolve) => drainWaiters.add(resolve));
        if (settled) {
          // The call ended while the write waited. Report its result, not a generic error.
          await done;
          throw closedError();
        }
      },
      end: async () => {
        if (!ended && !settled) {
          ended = true;
          stream.end();
        }
        await done;
      },
    };
  }

  #ensureReloadDeadlineTimer(): void {
    if (this.#reloadDeadlineTimer !== null) return;
    const intervalMs = Math.max(10, Math.min(250, Math.floor(this.#unaryTimeoutMs / 4)));
    this.#reloadDeadlineTimer = setInterval(() => {
      if (this.#pendingReloads.size === 0) {
        if (this.#reloadDeadlineTimer !== null) {
          clearInterval(this.#reloadDeadlineTimer);
          this.#reloadDeadlineTimer = null;
        }
        return;
      }
      const now = performance.now();
      for (const pending of this.#pendingReloads) {
        if (now >= pending.deadlineMs) {
          pending.cancel(new Error(`reloadEnvironment: timed out after ${pending.timeoutMs}ms`));
        }
      }
    }, intervalMs);
    this.#reloadDeadlineTimer.unref?.();
  }

  /**
   * Reload the emulator's `environment` camera scene with the given full `environment.ini` text.
   * Uses a lightweight unary path without per-call timers, parsers, or abort listeners
   * when no `signal` is passed (hot path at 15 fps).
   * @ref LLP 0030#mechanism — live camera source and frame switching via VirtualSceneService
   */
  reloadEnvironment(environmentConfig: string, signal?: AbortSignal): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      const unavailableError = this.#unavailableError();
      if (unavailableError) {
        reject(unavailableError);
        return;
      }
      if (signal?.aborted) {
        reject(abortReason(signal, "reloadEnvironment aborted"));
        return;
      }

      let framed: Buffer;
      try {
        framed = frameReloadEnvironmentRequest(environmentConfig);
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }

      let stream: http2.ClientHttp2Stream;
      try {
        stream = this.#session.request(this.#reloadHeaders);
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      let grpcStatus: string | null = null;
      let rawGrpcMessage = "";
      let httpStatus: string | null = null;
      let firstChunk: Buffer | null = null;
      let extraChunks: Buffer[] | null = null;
      let totalBytes = 0;
      let settled = false;

      const onAbort = signal
        ? () => {
            settle(abortReason(signal, "reloadEnvironment aborted"));
            try {
              stream.close(http2.constants.NGHTTP2_CANCEL);
            } catch {}
          }
        : null;

      const pending: PendingReload = {
        stream,
        deadlineMs: performance.now() + this.#unaryTimeoutMs,
        timeoutMs: this.#unaryTimeoutMs,
        cancel: (error: Error) => {
          settle(error);
          try {
            stream.close(http2.constants.NGHTTP2_CANCEL);
          } catch {}
        },
      };

      const settle = (error?: Error, result?: boolean) => {
        if (settled) return;
        settled = true;
        this.#pendingReloads.delete(pending);
        const wasActive = this.#activeStreams.delete(stream);
        if (onAbort) {
          signal!.removeEventListener("abort", onAbort);
        }
        if (error) reject(error);
        else resolve(result!);
        if (wasActive) {
          this.#finishDrainIfIdle();
        }
      };

      this.#activeStreams.set(stream, pending.cancel);
      this.#pendingReloads.add(pending);
      this.#ensureReloadDeadlineTimer();
      if (onAbort) {
        signal!.addEventListener("abort", onAbort, { once: true });
      }

      const takeStatus = (values: Record<string, unknown>) => {
        if (values[":status"] !== undefined) {
          const rawHttp = Array.isArray(values[":status"])
            ? values[":status"][0]
            : values[":status"];
          if (rawHttp !== undefined) httpStatus = String(rawHttp);
        }
        const rawStatus = Array.isArray(values["grpc-status"])
          ? values["grpc-status"][0]
          : values["grpc-status"];
        if (rawStatus === undefined) return;
        grpcStatus = String(rawStatus);
        const rawMsg = Array.isArray(values["grpc-message"])
          ? values["grpc-message"][0]
          : values["grpc-message"];
        rawGrpcMessage = rawMsg !== undefined ? String(rawMsg) : "";
      };

      stream.on("response", takeStatus as (headers: http2.IncomingHttpHeaders) => void);
      stream.on("trailers", takeStatus as (headers: http2.IncomingHttpHeaders) => void);
      stream.on("data", (chunk: Buffer) => {
        if (settled || chunk.length === 0) return;
        totalBytes += chunk.length;
        if (totalBytes > 5 + MAX_RELOAD_RESPONSE_BYTES) {
          settle(
            new Error(
              `reloadEnvironment: gRPC message exceeds ${MAX_RELOAD_RESPONSE_BYTES} byte limit`,
            ),
          );
          try {
            stream.close(http2.constants.NGHTTP2_CANCEL);
          } catch {}
          return;
        }
        if (firstChunk === null) {
          firstChunk = chunk;
        } else if (extraChunks === null) {
          extraChunks = [firstChunk, chunk];
        } else {
          extraChunks.push(chunk);
        }
      });
      stream.on("error", (error: Error) => {
        if (!settled) settle(new Error(`reloadEnvironment: ${error.message}`));
      });
      stream.on("close", () => {
        if (settled) return;
        if (grpcStatus !== null && grpcStatus !== "0") {
          settle(
            new EmulatorGrpcError(
              "reloadEnvironment",
              grpcStatus,
              decodeGrpcMessage(rawGrpcMessage),
            ),
          );
          return;
        }
        if (stream.rstCode && stream.rstCode !== http2.constants.NGHTTP2_NO_ERROR) {
          settle(new Error(`reloadEnvironment: stream reset (rstCode ${stream.rstCode})`));
          return;
        }
        if (grpcStatus !== "0") {
          const statusNote = httpStatus !== null ? ` (HTTP ${httpStatus})` : "";
          settle(new Error(`reloadEnvironment: stream closed without grpc status${statusNote}`));
          return;
        }
        const payload = extraChunks !== null ? Buffer.concat(extraChunks, totalBytes) : firstChunk;
        if (payload === null || payload.length === 0) {
          settle(new Error("reloadEnvironment returned no response"));
          return;
        }
        if (payload.length < 5) {
          settle(new Error("reloadEnvironment: truncated gRPC response header"));
          return;
        }
        if (payload[0] !== 0) {
          settle(new Error("reloadEnvironment: compressed gRPC frames are unsupported"));
          return;
        }
        const messageLength = payload.readUInt32BE(1);
        if (messageLength > MAX_RELOAD_RESPONSE_BYTES) {
          settle(
            new Error(
              `reloadEnvironment: gRPC message ${messageLength} exceeds ${MAX_RELOAD_RESPONSE_BYTES} byte limit`,
            ),
          );
          return;
        }
        if (payload.length < 5 + messageLength) {
          settle(new Error("reloadEnvironment: truncated gRPC response"));
          return;
        }
        if (payload.length > 5 + messageLength) {
          settle(new Error("reloadEnvironment: trailing bytes in gRPC response"));
          return;
        }
        if (messageLength === 0) {
          settle(undefined, false);
          return;
        }
        if (messageLength === 2 && payload[5] === 0x08 && (payload[6]! & 0x80) === 0) {
          settle(undefined, payload[6] !== 0);
          return;
        }
        try {
          settle(
            undefined,
            decodeReloadEnvironmentResponse(payload.subarray(5, 5 + messageLength)),
          );
        } catch (error) {
          settle(error instanceof Error ? error : new Error(String(error)));
        }
      });

      try {
        stream.end(framed);
      } catch (error) {
        settle(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#draining = false;
    this.#drainError = null;
    if (this.#drainTimer !== null) {
      clearTimeout(this.#drainTimer);
      this.#drainTimer = null;
    }
    if (this.#reloadDeadlineTimer !== null) {
      clearInterval(this.#reloadDeadlineTimer);
      this.#reloadDeadlineTimer = null;
    }
    if (this.#activeStreams.size > 0 || this.#finishingStreams.size > 0) {
      const closedError = new Error("emulator gRPC client is closed");
      for (const cancel of [...this.#activeStreams.values(), ...this.#finishingStreams]) {
        cancel(closedError);
      }
      this.#activeStreams.clear();
      this.#drainExemptStreams.clear();
      this.#finishingStreams.clear();
    }
    this.#pendingReloads.clear();
    try {
      this.#session.destroy();
    } catch {}
    this.#errorListeners.clear();
  }
}

/**
 * Still-image camera passthrough for the Android Emulator.
 *
 * The emulator's `-camera-back imagefile:<path>` mode renders a PNG as the
 * camera feed, and it re-reads that file every time the guest opens the camera
 * device. serve-emu therefore points a launch at a stable per-serial path and
 * changes the picture by rewriting the file: no emulator restart, only a camera
 * reopen in the app under test. The path has to be fixed at launch because the
 * emulator exposes no console or gRPC command that re-points a camera started
 * in `imagefile:` mode. A camera started in `environment` mode is different:
 * gRPC `reloadEnvironment` changes its source at runtime, with no camera reopen.
 * @ref LLP 0030#mechanism — environment mode uses gRPC reloadEnvironment; imagefile stays the fallback
 */
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  access,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { readEmuConsoleValue } from "./adb.ts";
import {
  CameraEngineRegistry,
  type CameraEngineRegistryOptions,
} from "./camera-engine-registry.ts";
import {
  cameraPlaceholderPath,
  writeEnvironmentIni,
  writeFileAtomic,
} from "./camera-feed-files.ts";
import {
  CameraEngineError,
  hasControlCharacters,
  parseIniValues,
  type CameraCapability,
  type CameraMode,
  type CameraModeReadResult,
  type DisposeCameraOptions,
} from "./camera-feed-validation.ts";
import { isEmulatorSerial } from "./device-capabilities.ts";
import { findEmulatorAvdDir, findEmulatorInstanceId } from "./emulator-grpc.ts";
import {
  emulatorVersionSupportsEnvironment,
  readEmulatorVersion,
  type EmulatorVersion,
} from "./emulator.ts";
import { execText } from "./exec.ts";
import { HttpBodyError, readBodyLimited } from "./request-body.ts";
import {
  CAMERA_FACINGS,
  type CameraFacing,
  type CameraFeedStatus,
  type CameraStatus,
} from "./shared/api-contracts.ts";

export type { CameraCapability, CameraFacing, CameraFeedStatus, CameraMode, CameraStatus };
export {
  CameraEngineError,
  CAMERA_STREAMING_STALE_MS,
  DEFAULT_LIVE_CAMERA_MAX_FPS,
  DEFAULT_LIVE_SLOT_COUNT,
  MAX_CAMERA_WS_FRAME_BYTES,
  MAX_WEBCAM_ID_LENGTH,
  buildEnvironmentIni,
  hasControlCharacters,
  isValidJpegFrame,
  isValidWebcamIdSyntax,
  parseEmulatorWebcamList,
  parseIniValues,
  type CameraEngineClock,
  type CameraEngineListeners,
  type CameraEngineState,
  type CameraErrorCode,
  type CameraModeReadResult,
  type CameraMutationOptions,
  type CameraSourceKind,
  type CameraSourceSpec,
  type CameraStoppedReason,
  type DisposeCameraOptions,
  type HostWebcam,
  type ReloadEnvironmentClient,
  type RemoveEngineFilesOptions,
  type StoredCameraImage,
} from "./camera-feed-validation.ts";
export { listHostWebcams } from "./emulator.ts";
export {
  cameraLiveSlotPath,
  cameraPlaceholderPath,
  readStoredCameraImage,
  removeEngineFiles,
  sanitizeCameraSerial,
  writeEnvironmentIni,
} from "./camera-feed-files.ts";
export { CameraFeedEngine, type CameraFeedEngineOptions } from "./camera-feed-engine.ts";
export {
  CameraEngineRegistry,
  type CameraEngineRegistryOptions,
} from "./camera-engine-registry.ts";

export const MAX_CAMERA_IMAGE_BYTES = 32 * 1024 * 1024;

const DEFAULT_FEED_ROOT = join(homedir(), ".cache", "serve-emu", "camera");

/** Read per call so tests and read-only home directories can redirect it. */
export function cameraFeedRoot(): string {
  const configured = process.env.SERVE_EMU_CAMERA_DIR;
  if (!configured || !configured.trim()) return DEFAULT_FEED_ROOT;
  if (configured.trim() !== configured || hasControlCharacters(configured)) {
    return configured;
  }
  return resolve(configured);
}
const PLACEHOLDER_SIZE = { width: 1280, height: 960 };
const PLACEHOLDER_CELL = 64;
const PLACEHOLDER_DARK: Rgb = [0x1e, 0x22, 0x29];
const PLACEHOLDER_LIGHT: Rgb = [0x49, 0x52, 0x60];
const PNG_SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
/** 4-byte length, 4-byte type, 4-byte CRC. */
const PNG_CHUNK_OVERHEAD_BYTES = 12;

type Rgb = readonly [number, number, number];

/**
 * A camera request the caller can fix: an unknown facing, a body that is not a
 * PNG the emulator can load, a device that has no imagefile camera. Anything
 * else the camera routes throw is this host's fault, and an unwritable or full
 * feed directory must not be reported as bad input.
 */
export class CameraInputError extends Error {
  readonly status = 400;

  constructor(message: string) {
    super(message);
    this.name = "CameraInputError";
  }
}

function isCameraFacing(value: unknown): value is CameraFacing {
  return typeof value === "string" && CAMERA_FACINGS.includes(value as CameraFacing);
}

export function parseCameraFacing(value: unknown): CameraFacing {
  if (value === undefined || value === null || value === "") return "back";
  if (!isCameraFacing(value)) {
    throw new CameraInputError(`facing must be one of: ${CAMERA_FACINGS.join(", ")}`);
  }
  return value;
}

function feedFileName(serial: string, facing: CameraFacing): string {
  return `${serial.replace(/[^A-Za-z0-9._-]/g, "_")}-${facing}.png`;
}

export function cameraFeedPath(serial: string, facing: CameraFacing): string {
  return join(cameraFeedRoot(), feedFileName(serial, facing));
}

export const ENVIRONMENT_CAMERA_LAUNCH_ARGS = [
  "-camera-back",
  "environment",
  "-camera-front",
  "environment",
] as const;

export function cameraLaunchArgs(
  serial: string,
  mode: "imagefile" | "environment" = "imagefile",
): string[] {
  if (mode === "environment") {
    return [...ENVIRONMENT_CAMERA_LAUNCH_ARGS];
  }
  return CAMERA_FACINGS.flatMap((facing) => [
    `-camera-${facing}`,
    `imagefile:${cameraFeedPath(serial, facing)}`,
  ]);
}

export function assertCameraSupported(serial: string): void {
  if (!isEmulatorSerial(serial)) {
    throw new CameraInputError(
      "camera image passthrough is supported for Android Emulator serials only",
    );
  }
}

export type PngSize = { width: number; height: number };

function readPngSize(bytes: Uint8Array): PngSize {
  if (bytes.length < 24 || !PNG_SIGNATURE.every((byte, i) => bytes[i] === byte)) {
    throw new CameraInputError(
      "camera image must be a PNG; the Android emulator imagefile camera loads PNG only",
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (String.fromCharCode(...bytes.subarray(12, 16)) !== "IHDR") {
    throw new CameraInputError("camera image PNG is missing its IHDR header");
  }
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  if (width < 1 || height < 1) {
    throw new CameraInputError("camera image PNG has zero dimensions");
  }
  return { width, height };
}

/**
 * Walk the chunk stream so a file that cannot be decoded is refused here rather
 * than becoming a solid magenta camera frame. Checks structure only, which is
 * what the demonstrated failures are: truncation, a corrupt or missing `IDAT`,
 * and a missing `IEND`. Bit depth, colour type and interlace are left alone
 * because the emulator's loader accepts more of those than is documented, and
 * guessing at an allowlist would reject images it renders fine.
 */
function assertPngChunkStream(bytes: Uint8Array): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = PNG_SIGNATURE.length;
  let sawImageData = false;

  while (offset + PNG_CHUNK_OVERHEAD_BYTES <= bytes.length) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    const end = offset + PNG_CHUNK_OVERHEAD_BYTES + length;
    if (end > bytes.length) {
      throw new CameraInputError(`camera image PNG is truncated inside its ${type} chunk`);
    }
    if (crc32(bytes.subarray(offset + 4, end - 4)) !== view.getUint32(end - 4)) {
      throw new CameraInputError(`camera image PNG has a corrupt ${type} chunk`);
    }
    if (type === "IDAT") sawImageData = true;
    if (type === "IEND") {
      if (!sawImageData) throw new CameraInputError("camera image PNG has no IDAT chunk");
      return;
    }
    offset = end;
  }

  throw new CameraInputError("camera image PNG is truncated before its IEND chunk");
}

export function assertCameraImage(bytes: Uint8Array): PngSize {
  if (bytes.length > MAX_CAMERA_IMAGE_BYTES) {
    throw new CameraInputError(`camera image exceeds ${MAX_CAMERA_IMAGE_BYTES} bytes`);
  }
  const size = readPngSize(bytes);
  assertPngChunkStream(bytes);
  return size;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/**
 * Indexed rather than `for..of`: this runs over a whole request body on the
 * event loop that also forwards video frames, and the iterator form measured
 * 3.4x slower over 32MB (325ms against 96ms).
 */
function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, body: Uint8Array): Buffer {
  const chunk = Buffer.alloc(body.length + 12);
  chunk.writeUInt32BE(body.length, 0);
  chunk.write(type, 4, "ascii");
  chunk.set(body, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + body.length)), 8 + body.length);
  return chunk;
}

function checkerboardScanlines(
  width: number,
  height: number,
  cell: number,
  dark: Rgb,
  light: Rgb,
): Buffer {
  const stride = width * 3 + 1;
  const templates = [Buffer.alloc(stride), Buffer.alloc(stride)];
  for (const [phase, row] of templates.entries()) {
    for (let x = 0; x < width; x += 1) {
      const color = (Math.floor(x / cell) + phase) % 2 === 0 ? dark : light;
      row.set(color, 1 + x * 3);
    }
  }
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    raw.set(templates[Math.floor(y / cell) % 2]!, y * stride);
  }
  return raw;
}

function encodeTruecolorPng(width: number, height: number, scanlines: Buffer): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(scanlines, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

let placeholderCache: { png: Buffer; digest: string } | null = null;

/** The "no image set" test card. Generated once, so its digest identifies it. */
export function placeholderCameraImage(): { png: Buffer; digest: string } {
  if (!placeholderCache) {
    const png = encodeTruecolorPng(
      PLACEHOLDER_SIZE.width,
      PLACEHOLDER_SIZE.height,
      checkerboardScanlines(
        PLACEHOLDER_SIZE.width,
        PLACEHOLDER_SIZE.height,
        PLACEHOLDER_CELL,
        PLACEHOLDER_DARK,
        PLACEHOLDER_LIGHT,
      ),
    );
    placeholderCache = { png, digest: digestOf(png) };
  }
  return placeholderCache;
}

function digestOf(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Replace the feed file in one step. The emulator falls back to a solid magenta
 * frame whenever it cannot parse the file, so a reader must never observe a
 * partial write. The staging name is unique per write, not per process, so two
 * concurrent writes to one facing cannot interleave into the same file.
 */
async function writeFeedFile(
  path: string,
  png: Uint8Array,
  beforeCommit?: () => void,
): Promise<void> {
  await mkdir(cameraFeedRoot(), { recursive: true });
  const staging = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(staging, png);
    beforeCommit?.();
    await rename(staging, path);
  } catch (error) {
    await unlink(staging).catch(() => {});
    throw error;
  }
}

async function readCameraFeedAtPath(facing: CameraFacing, path: string): Promise<CameraFeedStatus> {
  let bytes: Buffer;
  let stats: Awaited<ReturnType<typeof stat>>;
  try {
    [bytes, stats] = await Promise.all([readFile(path), stat(path)]);
  } catch {
    return {
      facing,
      path,
      present: false,
      placeholder: false,
      width: null,
      height: null,
      bytes: null,
      digest: null,
      updatedAt: null,
    };
  }
  const digest = digestOf(bytes);
  let size: PngSize | null = null;
  try {
    size = readPngSize(bytes);
  } catch {
    size = null;
  }
  return {
    facing,
    path,
    present: true,
    placeholder: digest === placeholderCameraImage().digest,
    width: size?.width ?? null,
    height: size?.height ?? null,
    bytes: bytes.byteLength,
    digest,
    updatedAt: stats.mtime.toISOString(),
  };
}

export async function readCameraFeed(
  serial: string,
  facing: CameraFacing,
): Promise<CameraFeedStatus> {
  return readCameraFeedAtPath(facing, cameraFeedPath(serial, facing));
}

/**
 * Resolve the running emulator's AVD directory from its local `pid_<PID>.ini`
 * discovery file when available (zero adb calls), falling back to
 * `adb emu avd path`.
 */
async function readEmulatorAvdDir(
  serial: string,
  runExec: typeof execText = execText,
): Promise<string | null> {
  if (!isEmulatorSerial(serial)) return null;
  if (runExec === execText) {
    const fromDiscovery = findEmulatorAvdDir(serial);
    if (fromDiscovery) return fromDiscovery;
  }
  return readEmuConsoleValue(serial, ["avd", "path"], runExec);
}

/**
 * Inspect `hardware-qemu.ini` (and `environment.ini` for `environment` mode)
 * in the running emulator's AVD directory, distinguishing an authoritative read
 * from a transient console/I/O failure so callers can cache the running mode
 * and AVD directory safely until disposal.
 * @ref LLP 0030#emulators-booted-with-the-old-flags — mode detection for attached emulators
 */
export async function readCameraModeDetailed(
  serial: string,
  runExec: typeof execText = execText,
  readEmulatorCwd?: (serial: string) => Promise<string | null> | string | null,
): Promise<CameraModeReadResult> {
  if (!isEmulatorSerial(serial)) return { mode: null, authoritative: true, avdDir: null };
  const avdPath = await readEmulatorAvdDir(serial, runExec);
  if (!avdPath) return { mode: null, authoritative: false, avdDir: null };
  let config: string;
  try {
    config = await readFile(join(avdPath, "hardware-qemu.ini"), "utf8");
  } catch {
    return { mode: null, authoritative: false, avdDir: avdPath };
  }
  const values = parseIniValues(config);
  if (CAMERA_FACINGS.every((facing) => values.get(`hw.camera.${facing}`) === "environment")) {
    let envIni: string;
    try {
      envIni = await readFile(join(avdPath, "environment.ini"), "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const authoritative = code === "ENOENT" || code === "ENOTDIR";
      return { mode: null, authoritative, avdDir: avdPath };
    }
    const mode = parseIniValues(envIni).get("version") === "1" ? "environment" : null;
    return {
      mode,
      authoritative: mode === "environment" || envIni.trim().length > 0,
      avdDir: avdPath,
    };
  }
  const cwdReader =
    readEmulatorCwd ??
    (runExec === execText ? (target: string) => readEmulatorProcessCwd(target, runExec) : null);
  let emulatorCwdPromise: Promise<string | null> | null = null;
  const getEmulatorCwd = () => {
    if (!emulatorCwdPromise) {
      emulatorCwdPromise = cwdReader ? Promise.resolve(cwdReader(serial)) : Promise.resolve(null);
    }
    return emulatorCwdPromise;
  };
  let allImagefileMatch = true;
  for (const facing of CAMERA_FACINGS) {
    if (
      !(await matchesImagefileFeed(
        values.get(`hw.camera.${facing}`),
        cameraFeedPath(serial, facing),
        getEmulatorCwd,
      ))
    ) {
      allImagefileMatch = false;
      break;
    }
  }
  if (allImagefileMatch) {
    return { mode: "imagefile", authoritative: true, avdDir: avdPath };
  }
  return { mode: null, authoritative: true, avdDir: avdPath };
}

/**
 * Inspect `hardware-qemu.ini` (and `environment.ini` for `environment` mode)
 * in the running emulator's AVD directory to determine how its cameras were
 * wired at launch.
 * @ref LLP 0030#emulators-booted-with-the-old-flags — mode detection for attached emulators
 */
export async function readCameraMode(
  serial: string,
  runExec: typeof execText = execText,
  readEmulatorCwd?: (serial: string) => Promise<string | null> | string | null,
): Promise<CameraMode> {
  return (await readCameraModeDetailed(serial, runExec, readEmulatorCwd)).mode;
}

async function readEmulatorProcessCwd(
  serial: string,
  runExec: typeof execText = execText,
): Promise<string | null> {
  const instanceId = findEmulatorInstanceId(serial);
  const pidMatch = instanceId?.match(/^pid:(\d+):/);
  if (!pidMatch) return null;
  const pid = pidMatch[1]!;
  if (process.platform === "linux") {
    try {
      const cwd = await readlink(`/proc/${pid}/cwd`);
      return isAbsolute(cwd) ? cwd : null;
    } catch {
      return null;
    }
  }
  if (process.platform === "darwin") {
    const res = await runExec("lsof", ["-a", "-p", pid, "-d", "cwd", "-Fn"], {
      timeout: 2_000,
      maxBuffer: 4 * 1024,
      lane: "interactive",
    });
    if (res.status !== 0 || res.error !== null) return null;
    const lines = res.stdout.split(/\r?\n/);
    const cwdIndex = lines.indexOf("fcwd");
    const pathLine = cwdIndex !== -1 ? lines[cwdIndex + 1] : undefined;
    const cwd = pathLine?.startsWith("n") ? pathLine.slice(1) : "";
    return isAbsolute(cwd) ? cwd : null;
  }
  return null;
}

async function sameTargetPath(a: string, b: string): Promise<boolean> {
  const resolvedA = resolve(a);
  const resolvedB = resolve(b);
  if (resolvedA === resolvedB) return true;
  try {
    const [realDirA, realDirB] = await Promise.all([
      realpath(dirname(resolvedA)),
      realpath(dirname(resolvedB)),
    ]);
    return realDirA === realDirB && basename(resolvedA) === basename(resolvedB);
  } catch {
    return false;
  }
}

async function matchesImagefileFeed(
  configured: string | undefined,
  expectedPath: string,
  getEmulatorCwd: () => Promise<string | null>,
): Promise<boolean> {
  if (!configured || !configured.startsWith("imagefile:")) return false;
  const rawPath = configured.slice("imagefile:".length);
  if (!rawPath) return false;
  if (configured === `imagefile:${expectedPath}`) return true;
  if (isAbsolute(rawPath)) {
    return sameTargetPath(rawPath, expectedPath);
  }
  const emulatorCwd = await getEmulatorCwd();
  if (!emulatorCwd || !isAbsolute(emulatorCwd)) return false;
  return sameTargetPath(resolve(emulatorCwd, rawPath), expectedPath);
}

/**
 * Ask the running emulator whether serve-emu's feeds are its camera source.
 *
 * `hardware-qemu.ini` in the AVD data directory is the effective hardware
 * config the emulator writes at launch, so it merges the static `config.ini`
 * with the launch flags and reports the truth for either wiring route. The
 * serial resolves to that directory through the console at read time, so a
 * recycled serial cannot report an earlier run's wiring, and the answer
 * survives a serve-emu restart. Anything unreadable means unwired.
 */
export async function readCameraWiring(
  serial: string,
  runExec: typeof execText = execText,
  readEmulatorCwd?: (serial: string) => Promise<string | null> | string | null,
): Promise<boolean> {
  return (await readCameraMode(serial, runExec, readEmulatorCwd)) !== null;
}

/**
 * Read the Android guest kernel's per-boot UUID (`/proc/sys/kernel/random/boot_id`).
 * Used as a fallback instance identity only when no local `pid_<PID>.ini`
 * discovery file exists yet (for example before `adb emu grpc` activates gRPC,
 * in `imagefile` mode, or for remote/containerized emulators).
 */
async function readEmulatorBootId(
  serial: string,
  runExec: typeof execText = execText,
): Promise<string | null> {
  if (!isEmulatorSerial(serial)) return null;
  const result = await runExec(
    "adb",
    ["-s", serial, "shell", "cat", "/proc/sys/kernel/random/boot_id"],
    { timeout: 2_000, maxBuffer: 4 * 1024, lane: "interactive" },
  );
  if (result.status !== 0 || result.error !== null) return null;
  const bootId = result.stdout.trim();
  return bootId ? `boot:${bootId}` : null;
}

/**
 * Record camera mode and launched emulator binary version into `registry` for
 * a newly spawned emulator process, leaving other serials independent.
 * @ref LLP 0030#emulator-version-and-fallback — prime mode and version support for newly spawned emulators
 */
export function recordEmulatorLaunchCameraState(
  registry: CameraEngineRegistry,
  launch: {
    serial: string;
    ownsProcess: boolean;
    cameraMode?: CameraMode;
    avdDir?: string;
    emulatorVersion?: EmulatorVersion | null;
  },
): void {
  if (!launch.ownsProcess) return;
  if (launch.cameraMode !== undefined && launch.cameraMode !== null) {
    registry.setMode(launch.serial, launch.cameraMode, undefined, launch.avdDir);
  }
  if (launch.emulatorVersion !== undefined) {
    registry.setVersionSupported(
      launch.serial,
      launch.emulatorVersion !== null
        ? emulatorVersionSupportsEnvironment(launch.emulatorVersion)
        : launch.cameraMode === "environment",
    );
  }
}

/** Create a `CameraEngineRegistry` wired to serve-emu's feed root and mode/version checks. */
export function createCameraEngineRegistry(
  overrides: Partial<CameraEngineRegistryOptions> & {
    readVersion?: () => Promise<EmulatorVersion | null>;
  } = {},
): CameraEngineRegistry {
  const { readVersion, ...registryOverrides } = overrides;
  const versionReader = readVersion ?? (() => readEmulatorVersion());
  const useDefaultInstanceTracking =
    overrides.readInstanceId === undefined &&
    overrides.readFallbackInstanceId === undefined &&
    overrides.readMode === undefined &&
    overrides.readModeDetailed === undefined;
  const useDefaultAvdDir =
    overrides.readAvdDir === undefined &&
    overrides.readMode === undefined &&
    overrides.readModeDetailed === undefined;
  return new CameraEngineRegistry({
    feedRoot: cameraFeedRoot,
    placeholderPng: () => placeholderCameraImage().png,
    readModeDetailed: (serial) => readCameraModeDetailed(serial),
    ...(useDefaultInstanceTracking
      ? {
          readInstanceId: (serial: string) => findEmulatorInstanceId(serial),
          readFallbackInstanceId: (serial: string) => readEmulatorBootId(serial),
        }
      : {}),
    ...(useDefaultAvdDir ? { readAvdDir: (serial: string) => readEmulatorAvdDir(serial) } : {}),
    isVersionSupported: async (mode) => {
      if (mode === "environment") return true;
      const version = await versionReader();
      return version !== null && emulatorVersionSupportsEnvironment(version);
    },
    ...registryOverrides,
  });
}

const defaultCameraRegistry = createCameraEngineRegistry();

/** Dispose the live camera feed engine, stored state, and slot files for `serial`. */
export function disposeCamera(
  serial: string,
  registry: CameraEngineRegistry = defaultCameraRegistry,
  options?: DisposeCameraOptions,
): Promise<void> {
  return registry.dispose(serial, options);
}

/**
 * Determine camera mode, live support, restart requirement, and launch args
 * for a device serial.
 * @ref LLP 0030#emulator-version-and-fallback — liveSupported and emulatorRestartRequired
 */
export async function readCameraCapability(
  serial: string,
  options: {
    readMode?: (serial: string) => Promise<CameraMode>;
    readVersion?: () => Promise<readonly [number, number, number] | null>;
    registry?: CameraEngineRegistry;
  } = {},
): Promise<CameraCapability> {
  const supported = isEmulatorSerial(serial);
  if (!supported) {
    return {
      serial,
      supported: false,
      mode: null,
      wiredAtLaunch: false,
      liveSupported: false,
      emulatorRestartRequired: false,
      launchArgs: cameraLaunchArgs(serial, "imagefile"),
    };
  }
  const registry = options.registry ?? defaultCameraRegistry;
  const mode = await (options.readMode ?? ((target) => registry.readMode(target)))(serial);
  const unimplemented = registry.isUnimplemented(serial);
  const versionSupported = await registry.isVersionSupported(mode, serial, options.readVersion);
  const liveSupported = versionSupported && !unimplemented;
  const emulatorRestartRequired = liveSupported && mode !== "environment";
  return {
    serial,
    supported: true,
    mode,
    wiredAtLaunch: mode !== null,
    liveSupported,
    emulatorRestartRequired,
    // @ref LLP 0008#get-apicamera — launchArgs follows liveSupported, not the running emulator's mode
    launchArgs: cameraLaunchArgs(serial, liveSupported ? "environment" : "imagefile"),
  };
}

async function readEnvironmentFeedStatus(
  serial: string,
  registry: CameraEngineRegistry,
  facing: CameraFacing,
  initialPath?: string,
): Promise<CameraFeedStatus> {
  const firstPath = initialPath ?? (await registry.resolveStoredOrPlaceholderPath(serial));
  const first = await readCameraFeedAtPath(facing, firstPath);
  if (first.present) return first;
  const nextPath = await registry.resolveStoredOrPlaceholderPath(serial);
  if (nextPath !== firstPath) {
    return readCameraFeedAtPath(facing, nextPath);
  }
  return first;
}

/**
 * Whether a camera request is satisfied by the emulator this launch resolved.
 *
 * A launch that spawned the emulator wired the feeds itself. A launch that
 * reattached to a running AVD cannot change its camera source, but that AVD may
 * already carry serve-emu's feeds from an earlier launch, so ask the emulator
 * before refusing. A serve-emu restart, or a second host, therefore keeps using
 * a camera that already works.
 */
export async function cameraLaunchIsWired(
  launch: { serial: string; cameraFeed: boolean },
  readWiring: typeof readCameraWiring = readCameraWiring,
): Promise<boolean> {
  return launch.cameraFeed || (await readWiring(launch.serial));
}

export async function readCameraStatus(
  serial: string,
  readWiring: typeof readCameraWiring = readCameraWiring,
  options: {
    readMode?: (serial: string) => Promise<CameraMode>;
    readVersion?: () => Promise<EmulatorVersion | null>;
    registry?: CameraEngineRegistry;
  } = {},
): Promise<CameraStatus> {
  const supported = isEmulatorSerial(serial);
  if (!supported) {
    return {
      serial,
      supported: false,
      wiredAtLaunch: false,
      launchArgs: cameraLaunchArgs(serial, "imagefile"),
      feeds: CAMERA_FACINGS.map((facing) => ({
        facing,
        path: cameraFeedPath(serial, facing),
        present: false,
        placeholder: false,
        width: null,
        height: null,
        bytes: null,
        digest: null,
        updatedAt: null,
      })),
    };
  }
  const registry = options.registry ?? defaultCameraRegistry;
  const modeReader =
    options.readMode ??
    (readWiring === readCameraWiring ? (target: string) => registry.readMode(target) : undefined);
  const mode = modeReader ? await modeReader(serial) : null;
  const wiredAtLaunch = modeReader ? mode !== null : await readWiring(serial);
  const liveSupported =
    !registry.isUnimplemented(serial) &&
    (await registry.isVersionSupported(mode, serial, options.readVersion));
  const feeds =
    mode === "environment"
      ? await (async () => {
          const shared = await readEnvironmentFeedStatus(serial, registry, "back");
          return CAMERA_FACINGS.map((facing) => ({ ...shared, facing }));
        })()
      : await Promise.all(CAMERA_FACINGS.map((facing) => readCameraFeed(serial, facing)));
  return {
    serial,
    supported,
    wiredAtLaunch,
    // @ref LLP 0008#get-apicamera — launchArgs follows liveSupported, not the running emulator's mode
    launchArgs: cameraLaunchArgs(serial, liveSupported ? "environment" : "imagefile"),
    feeds,
  };
}

export async function setCameraImage(
  serial: string,
  facing: CameraFacing,
  png: Uint8Array,
  options: {
    mode?: CameraMode;
    registry?: CameraEngineRegistry;
    beforeMutation?: () => void;
  } = {},
): Promise<CameraFeedStatus> {
  assertCameraSupported(serial);
  assertCameraImage(png);
  options.beforeMutation?.();
  // @ref LLP 0008#still-image-routes — environment mode routes still images through the feed engine
  if (options.mode === "environment") {
    const registry = options.registry ?? defaultCameraRegistry;
    const engine = await registry.getOrCreateSynced(serial, {}, options.beforeMutation);
    const { path } = await engine.setStillImage(png, { beforeCommit: options.beforeMutation });
    return readEnvironmentFeedStatus(serial, registry, facing, path);
  }
  await writeFeedFile(cameraFeedPath(serial, facing), png, options.beforeMutation);
  return readCameraFeed(serial, facing);
}

export async function clearCameraImage(
  serial: string,
  facing: CameraFacing,
  options: {
    mode?: CameraMode;
    registry?: CameraEngineRegistry;
    beforeMutation?: () => void;
  } = {},
): Promise<CameraFeedStatus> {
  assertCameraSupported(serial);
  options.beforeMutation?.();
  if (options.mode === "environment") {
    const registry = options.registry ?? defaultCameraRegistry;
    const engine = await registry.getOrCreateSynced(serial, {}, options.beforeMutation);
    await engine.clearStillImage({ beforeCommit: options.beforeMutation });
    return readEnvironmentFeedStatus(serial, registry, facing, engine.storedOrPlaceholderPath());
  }
  await writeFeedFile(
    cameraFeedPath(serial, facing),
    placeholderCameraImage().png,
    options.beforeMutation,
  );
  return readCameraFeed(serial, facing);
}

/** Drop staging files this serial's earlier runs left behind on a crash. */
async function sweepStagingFiles(serial: string): Promise<void> {
  const root = cameraFeedRoot();
  const prefixes = CAMERA_FACINGS.map((facing) => `${feedFileName(serial, facing)}.`);
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return;
  }
  await Promise.all(
    names
      .filter((name) => name.endsWith(".tmp") && prefixes.some((prefix) => name.startsWith(prefix)))
      .map((name) => unlink(join(root, name)).catch(() => {})),
  );
}

/**
 * Put every facing in a known state before the emulator starts. Always writes,
 * rather than keeping whatever is on disk: serials are recycled
 * (`emulator-<port>`), and a launch only reaches here when it spawned a fresh
 * emulator, so an existing file belongs to an unrelated earlier run and must
 * not become this app's camera. An absent or unparsable file would render as
 * solid magenta, which reads as a broken camera.
 */
export async function seedCameraFeeds(serial: string): Promise<void> {
  const { png } = placeholderCameraImage();
  await sweepStagingFiles(serial);
  await Promise.all(
    CAMERA_FACINGS.map((facing) => writeFeedFile(cameraFeedPath(serial, facing), png)),
  );
}

/** Remove stale per-facing `imagefile:` PNGs and staging temps left by an earlier run on this serial. */
async function removeLegacyCameraFeeds(serial: string): Promise<void> {
  await sweepStagingFiles(serial);
  await Promise.all(
    CAMERA_FACINGS.map((facing) => unlink(cameraFeedPath(serial, facing)).catch(() => {})),
  );
}

/**
 * Prepare an emulator launch in `environment` mode: clean any stale engine
 * and legacy `imagefile:` files for the recycled serial, write the placeholder
 * PNG, write `<avdDir>/environment.ini` atomically with `version = 1` and the
 * placeholder `scene.mode`, and return the `-camera-* environment` launch flags.
 * @ref LLP 0030#mechanism — write environment.ini and placeholder before boot
 */
export async function prepareEnvironmentCameraLaunch(
  serial: string,
  avdDir: string,
  registry: CameraEngineRegistry = defaultCameraRegistry,
): Promise<string[]> {
  const root = cameraFeedRoot();
  if (!root || hasControlCharacters(root)) {
    throw new CameraEngineError("unavailable", "camera feed path contains a control character");
  }
  if (root.trim() !== root) {
    throw new CameraEngineError(
      "unavailable",
      "camera feed path must not have leading or trailing whitespace",
    );
  }
  const placeholderPath = cameraPlaceholderPath(serial, root);
  if (!placeholderPath || hasControlCharacters(placeholderPath)) {
    throw new CameraEngineError("unavailable", "camera feed path contains a control character");
  }
  if (placeholderPath.trim() !== placeholderPath) {
    throw new CameraEngineError(
      "unavailable",
      "camera feed path must not have leading or trailing whitespace",
    );
  }
  if (!isAbsolute(placeholderPath)) {
    throw new CameraEngineError("unavailable", "camera feed path must be an absolute path");
  }
  if (!avdDir || hasControlCharacters(avdDir)) {
    throw new CameraEngineError("unavailable", "AVD directory path contains a control character");
  }
  if (avdDir.trim() !== avdDir) {
    throw new CameraEngineError(
      "unavailable",
      "AVD directory path must not have leading or trailing whitespace",
    );
  }
  if (!isAbsolute(avdDir)) {
    throw new CameraEngineError("unavailable", "AVD directory path must be an absolute path");
  }
  const avdStats = await stat(avdDir);
  if (!avdStats.isDirectory()) {
    throw new Error(`AVD path is not a directory: ${avdDir}`);
  }
  await access(avdDir, fsConstants.W_OK);
  await registry.dispose(serial);
  await removeLegacyCameraFeeds(serial);
  await writeFileAtomic(placeholderPath, root, placeholderCameraImage().png);
  await writeEnvironmentIni(avdDir, `imagefile:${placeholderPath}`);
  return [...ENVIRONMENT_CAMERA_LAUNCH_ARGS];
}

export async function readCameraImage(
  serial: string,
  facing: CameraFacing,
  options: {
    mode?: CameraMode;
    registry?: CameraEngineRegistry;
  } = {},
): Promise<Buffer | null> {
  if (options.mode === "environment") {
    const registry = options.registry ?? defaultCameraRegistry;
    const path = await registry.resolveStoredOrPlaceholderPath(serial);
    const engine = registry.get(serial);
    if (engine) return engine.readStoredImage();
    try {
      return await readFile(path);
    } catch {
      const nextEngine = registry.get(serial);
      if (nextEngine) return nextEngine.readStoredImage();
      const nextPath = await registry.resolveStoredOrPlaceholderPath(serial);
      if (nextPath !== path) {
        try {
          return await readFile(nextPath);
        } catch {
          return null;
        }
      }
      return null;
    }
  }
  try {
    return await readFile(cameraFeedPath(serial, facing));
  } catch {
    return null;
  }
}

/**
 * Serve a feed image without copying it. A feed is up to 32MB, and re-viewing
 * the same memory keeps that off the event loop that also forwards video
 * frames. `readFile` types its buffer over `ArrayBufferLike`, which `BodyInit`
 * refuses, so the view narrows it; a Node buffer never sits on a
 * `SharedArrayBuffer`.
 */
export function cameraImageResponse(png: Uint8Array): Response {
  const bytes = new Uint8Array(png.buffer as ArrayBuffer, png.byteOffset, png.byteLength);
  return new Response(bytes, {
    headers: { "Content-Type": "image/png", "Cache-Control": "no-store" },
  });
}

export type CameraRequestContext = {
  serial: string;
  /** Injectable so a host's tests need no live emulator console. */
  readWiring?: typeof readCameraWiring;
  /** Injectable mode reader; takes precedence over `readWiring` when supplied. */
  readMode?: (serial: string) => Promise<CameraMode>;
  /** Injectable emulator version reader for deterministic `launchArgs` in tests. */
  readVersion?: () => Promise<EmulatorVersion | null>;
  /** Engine registry for `environment` mode; defaults to `defaultCameraRegistry`. */
  registry?: CameraEngineRegistry;
  /**
   * Runs after the body is read and before the feed file changes, so a host can
   * refuse a mutation whose device session moved on while the body streamed in.
   */
  beforeMutation?: () => void;
  errorResponse?: (error: unknown) => Response;
};

/**
 * Only the input validators and the body reader know a request is the caller's
 * fault. Everything else that reaches here failed on this host, so it reports
 * 500 rather than sending an agent off to fix a PNG that was already fine.
 * A host that supplies its own `errorResponse` owes the same split.
 */
function defaultCameraErrorResponse(error: unknown): Response {
  if (error instanceof HttpBodyError) {
    return Response.json(
      { ok: false, code: error.code, error: error.message },
      { status: error.status },
    );
  }
  if (error instanceof CameraEngineError) {
    return Response.json(
      { ok: false, code: error.code, error: error.message },
      { status: error.status },
    );
  }
  return Response.json(
    { ok: false, error: error instanceof Error ? error.message : String(error) },
    { status: error instanceof CameraInputError ? error.status : 500 },
  );
}

const methodNotAllowed = () => new Response("method not allowed", { status: 405 });

/**
 * A host that must resolve a device serial before it can build the context asks
 * this first, so a non-camera request never pays for that resolve.
 */
export function isCameraPath(pathname: string): boolean {
  return pathname === "/api/camera" || pathname === "/api/camera/image";
}

/**
 * The one camera HTTP handler. Both the standalone server and the middleware
 * router mount it, so the routes cannot drift apart; each supplies only the
 * serial and its own session and error policy.
 */
export async function handleCameraRequest(
  request: Request,
  url: URL,
  context: CameraRequestContext,
): Promise<Response | null> {
  if (!isCameraPath(url.pathname)) return null;
  const isStatusPath = url.pathname === "/api/camera";

  const { serial } = context;
  const registry = context.registry ?? defaultCameraRegistry;
  const hasLegacyWiringOverride =
    context.readWiring !== undefined && context.readWiring !== readCameraWiring;
  const readMode: (target: string) => Promise<CameraMode> = context.readMode
    ? context.readMode
    : hasLegacyWiringOverride
      ? async (target) => ((await context.readWiring!(target)) ? "imagefile" : null)
      : (target) => registry.readMode(target);
  const readWiring = hasLegacyWiringOverride
    ? context.readWiring!
    : async (target: string) => (await readMode(target)) !== null;
  const errorResponse = context.errorResponse ?? defaultCameraErrorResponse;
  const statusResponse = async (knownMode?: CameraMode) => {
    const modeReader = knownMode !== undefined ? async () => knownMode : readMode;
    return Response.json({
      ok: true,
      camera: await readCameraStatus(serial, readWiring, {
        readMode: modeReader,
        readVersion: context.readVersion,
        registry: context.registry,
      }),
    });
  };

  if (isStatusPath) {
    if (request.method !== "GET") return methodNotAllowed();
    try {
      return await statusResponse();
    } catch (error) {
      return errorResponse(error);
    }
  }

  if (request.method !== "GET" && request.method !== "POST" && request.method !== "DELETE") {
    return methodNotAllowed();
  }

  try {
    const facing = parseCameraFacing(url.searchParams.get("facing"));
    if (request.method === "GET") {
      if (!isEmulatorSerial(serial)) {
        return Response.json(
          {
            ok: false,
            code: "not_found",
            error: `no camera image is set for ${facing}`,
          },
          { status: 404 },
        );
      }
      const mode = await readMode(serial);
      const png = await readCameraImage(serial, facing, { mode, registry });
      if (!png) {
        return Response.json(
          {
            ok: false,
            code: "not_found",
            error: `no camera image is set for ${facing}`,
          },
          { status: 404 },
        );
      }
      return cameraImageResponse(png);
    }
    if (request.method === "POST") {
      const png = await readBodyLimited(request, MAX_CAMERA_IMAGE_BYTES);
      context.beforeMutation?.();
      assertCameraSupported(serial);
      assertCameraImage(png);
      const mode = await readMode(serial);
      context.beforeMutation?.();
      await setCameraImage(serial, facing, png, {
        mode,
        registry,
        beforeMutation: context.beforeMutation,
      });
      return await statusResponse(mode);
    }
    context.beforeMutation?.();
    assertCameraSupported(serial);
    const mode = await readMode(serial);
    context.beforeMutation?.();
    await clearCameraImage(serial, facing, {
      mode,
      registry,
      beforeMutation: context.beforeMutation,
    });
    return await statusResponse(mode);
  } catch (error) {
    return errorResponse(error);
  }
}

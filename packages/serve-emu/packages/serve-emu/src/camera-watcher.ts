/**
 * Event-driven on-device camera usage, physical rotation, and display watcher
 * for Android Emulators, backed by `dist/camera-watcher.dex` under
 * `app_process` with automatic fallback to `adb shell dumpsys media.camera`
 * polling.
 *
 * @ref LLP 0030#detection-of-an-app-that-uses-the-camera — DEX watcher, debounce, accelerometer rotation, and dumpsys fallback
 * @ref LLP 0008#get-apicamera — inUse, activeCameras, and physicalRotation contract
 */
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { SYSTEM_ENGINE_CLOCK, type CameraEngineClock } from "./camera-feed-validation.ts";
import { isEmulatorSerial } from "./device-capabilities.ts";
import { execText } from "./exec.ts";
import type { CameraFacing } from "./shared/api-contracts.ts";

const here = dirname(fileURLToPath(import.meta.url));
// `src/camera-watcher.ts` → `<pkg>/dist`; `dist/camera-watcher.js` → `<pkg>/dist`.
export const CAMERA_WATCHER_DEX_PATH = join(here, "..", "dist", "camera-watcher.dex");
export const CAMERA_WATCHER_MAIN_CLASS = "dev.expo.serveemu.CameraWatcher";

/** Timeout waiting for `CameraWatcher` to emit its startup `ready` NDJSON event. */
export const CAMERA_WATCHER_READY_TIMEOUT_MS = 5_000;
/** Timeout for individual `adb` staging or fallback `dumpsys` calls. */
export const CAMERA_WATCHER_ADB_TIMEOUT_MS = 5_000;
/** Grace window after sending `STOP\n` before sending `SIGKILL`. */
export const CAMERA_WATCHER_EXIT_TIMEOUT_MS = 1_500;
/**
 * Host-side debounce on `inUse: true -> false` so apps that close one camera
 * before reopening the other asynchronously during front↔back switching do not
 * momentarily drop `inUse` (while `false -> true` always fires with 0 ms delay).
 * @ref LLP 0030#detection-of-an-app-that-uses-the-camera — host-side debounce for camera switching
 */
export const CAMERA_WATCHER_IN_USE_DROP_DEBOUNCE_MS = 100;
/** Automatic `dumpsys media.camera` fallback polling interval. */
export const CAMERA_WATCHER_FALLBACK_POLL_MS = 1_000;
/** Maximum consecutive rapid DEX failures before remaining on `dumpsys` fallback. */
export const CAMERA_WATCHER_MAX_RESTARTS = 3;
/** Minimum healthy DEX uptime after which consecutive restart failures reset to zero. */
export const CAMERA_WATCHER_STABLE_UPTIME_MS = 15_000;
/** Initial restart backoff before attempting to relaunch the DEX helper. */
const CAMERA_WATCHER_RESTART_BASE_MS = 500;
const CAMERA_WATCHER_RESTART_MAX_MS = 10_000;
const MAX_NDJSON_LINE_CHARS = 256 * 1024;
const MAX_STDERR_CHARS = 8 * 1024;

// Mirrors CameraWatcher.java's 15-degree hysteresis deadband around 45-degree quadrant boundaries.
const HYSTERESIS_KEEP_RADIUS_DEG = 52.5;
const MIN_XY_MAG_SQ = 4.0;

export type PhysicalRotation = 0 | 1 | 2 | 3;

export type ActiveCamera = {
  cameraId: string;
  facing: CameraFacing;
};

export type CameraMetadata = {
  id: string;
  facing: CameraFacing | "external" | "unknown";
  sensorOrientation: number | null;
  activeArray: { width: number; height: number } | null;
  fpsRanges: readonly (readonly [number, number])[];
};

export type DisplayMetadata = {
  width: number;
  height: number;
  rotation: PhysicalRotation;
};

export type CameraWatcherSensorMode = "auto" | "on" | "off";

export type CameraWatcherMode = "idle" | "starting" | "dex" | "fallback" | "disposed";

export type CameraWatcherSnapshot = {
  mode: CameraWatcherMode;
  inUse: boolean | null;
  activeCameraIds: readonly string[];
  activeCameras: readonly ActiveCamera[];
  activeFacing: CameraFacing | null;
  physicalRotation: PhysicalRotation | null;
  cameras: readonly CameraMetadata[];
  display: DisplayMetadata | null;
};

export type CameraUsageReadResult = {
  inUse: boolean | null;
  activeCameraIds: readonly string[];
  activeCameras: readonly ActiveCamera[];
  activeFacing: CameraFacing | null;
};

export type CameraWatcherEvent =
  | {
      type: "ready";
      monoMs: number;
      cameras: CameraMetadata[];
      display: DisplayMetadata | null;
      inUseIds: string[];
      physicalRotation: PhysicalRotation | null;
    }
  | {
      type: "camera";
      id: string;
      available: boolean;
      monoMs: number;
    }
  | {
      type: "rotation";
      physicalRotation: PhysicalRotation;
      monoMs: number;
    }
  | {
      type: "display";
      width: number;
      height: number;
      rotation: PhysicalRotation;
      monoMs: number;
    };

export interface CameraWatcherChild {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  once(event: "error", listener: (error: Error) => void): this;
  kill(signal?: NodeJS.Signals): boolean;
}

export type CameraWatcherAdbResult = {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error | null;
  timedOut?: boolean;
};

export type CameraWatcherRuntime = {
  dexPath?: string;
  readDexBytes?: (path: string) => Promise<Uint8Array>;
  runAdb?: (
    serial: string,
    args: string[],
    options: { timeout: number; signal?: AbortSignal },
  ) => Promise<CameraWatcherAdbResult>;
  spawnAdb?: (serial: string, args: string[]) => CameraWatcherChild;
  clock?: CameraEngineClock;
};

export type CameraWatcherOptions = {
  serial: string;
  runtime?: CameraWatcherRuntime;
  readyTimeoutMs?: number;
  adbTimeoutMs?: number;
  exitTimeoutMs?: number;
  inUseDropDebounceMs?: number;
  fallbackPollIntervalMs?: number;
  maxRestarts?: number;
  stableUptimeMs?: number;
  restartBaseDelayMs?: number;
  sensorMode?: CameraWatcherSensorMode;
  onChange?: (snapshot: CameraWatcherSnapshot) => void;
};

let cachedDefaultDex: Promise<{ path: string; remotePath: string }> | null = null;
let tempStagingCounter = 0;

function isPhysicalRotation(value: unknown): value is PhysicalRotation {
  return value === 0 || value === 1 || value === 2 || value === 3;
}

function isFiniteNonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function parseCameraMetadataEntry(raw: unknown): CameraMetadata | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== "string" || obj.id.length === 0) return null;
  const facing =
    obj.facing === "back" ||
    obj.facing === "front" ||
    obj.facing === "external" ||
    obj.facing === "unknown"
      ? obj.facing
      : "unknown";
  const sensorOrientation =
    typeof obj.sensorOrientation === "number" && Number.isInteger(obj.sensorOrientation)
      ? obj.sensorOrientation
      : null;

  let activeArray: { width: number; height: number } | null = null;
  if (typeof obj.activeArray === "object" && obj.activeArray !== null) {
    const arr = obj.activeArray as Record<string, unknown>;
    if (isPositiveInt(arr.width) && isPositiveInt(arr.height)) {
      activeArray = { width: arr.width, height: arr.height };
    }
  }

  const fpsRanges: [number, number][] = [];
  if (Array.isArray(obj.fpsRanges)) {
    for (const item of obj.fpsRanges) {
      if (
        Array.isArray(item) &&
        item.length === 2 &&
        typeof item[0] === "number" &&
        typeof item[1] === "number" &&
        Number.isFinite(item[0]) &&
        Number.isFinite(item[1])
      ) {
        fpsRanges.push([item[0], item[1]]);
      }
    }
  }

  return {
    id: obj.id,
    facing,
    sensorOrientation,
    activeArray,
    fpsRanges,
  };
}

function parseDisplayMetadata(raw: unknown): DisplayMetadata | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  if (
    !isPositiveInt(obj.width) ||
    !isPositiveInt(obj.height) ||
    !isPhysicalRotation(obj.rotation)
  ) {
    return null;
  }
  return {
    width: obj.width,
    height: obj.height,
    rotation: obj.rotation,
  };
}

/**
 * Parse a single NDJSON stdout line from `CameraWatcher.java`. Returns `null`
 * for empty, malformed, or unrecognized lines without throwing.
 */
export function parseCameraWatcherEvent(line: string): CameraWatcherEvent | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed[0] !== "{") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const monoMs = isFiniteNonNegInt(obj.monoMs) ? obj.monoMs : 0;

  switch (obj.type) {
    case "ready": {
      const cameras: CameraMetadata[] = [];
      if (Array.isArray(obj.cameras)) {
        for (const item of obj.cameras) {
          const parsedCamera = parseCameraMetadataEntry(item);
          if (parsedCamera) cameras.push(parsedCamera);
        }
      }
      const inUseIds: string[] = [];
      if (Array.isArray(obj.inUseIds)) {
        const seen = new Set<string>();
        for (const item of obj.inUseIds) {
          if (typeof item === "string" && item.length > 0 && !seen.has(item)) {
            seen.add(item);
            inUseIds.push(item);
          }
        }
      }
      const display = parseDisplayMetadata(obj.display);
      const physicalRotation = isPhysicalRotation(obj.physicalRotation)
        ? obj.physicalRotation
        : null;
      return {
        type: "ready",
        monoMs,
        cameras,
        display,
        inUseIds,
        physicalRotation,
      };
    }
    case "camera": {
      if (typeof obj.id !== "string" || obj.id.length === 0 || typeof obj.available !== "boolean") {
        return null;
      }
      return {
        type: "camera",
        id: obj.id,
        available: obj.available,
        monoMs,
      };
    }
    case "rotation": {
      if (!isPhysicalRotation(obj.physicalRotation)) return null;
      return {
        type: "rotation",
        physicalRotation: obj.physicalRotation,
        monoMs,
      };
    }
    case "display": {
      const display = parseDisplayMetadata(obj);
      if (!display) return null;
      return {
        type: "display",
        width: display.width,
        height: display.height,
        rotation: display.rotation,
        monoMs,
      };
    }
    default:
      return null;
  }
}

/**
 * Pure TypeScript mirror of `CameraWatcher.classifyPhysicalRotation` for
 * testing and reference: maps accelerometer `(ax, ay, az)` in m/s² to physical
 * rotation quarter turns (`0 | 1 | 2 | 3`) with a 15-degree hysteresis
 * deadband centered on the 45-degree quadrant boundaries.
 */
export function classifyAccelerometerRotation(
  ax: number,
  ay: number,
  az: number,
  currentRotation: PhysicalRotation | null,
): PhysicalRotation | null {
  if (!Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(az)) {
    return currentRotation;
  }
  const xySq = ax * ax + ay * ay;
  if (xySq < MIN_XY_MAG_SQ || xySq * 4 < az * az) {
    return currentRotation;
  }
  let angleDeg = (Math.atan2(ax, ay) * 180) / Math.PI;
  if (angleDeg < 0) angleDeg += 360;
  if (currentRotation !== null) {
    const centerDeg = currentRotation * 90;
    let diff = Math.abs(angleDeg - centerDeg);
    if (diff > 180) diff = 360 - diff;
    if (diff <= HYSTERESIS_KEEP_RADIUS_DEG) {
      return currentRotation;
    }
  }
  return (Math.floor((angleDeg + 45) / 90) & 3) as PhysicalRotation;
}

/**
 * Resolve a camera ID to `"back"` or `"front"`, preferring `CameraCharacteristics`
 * metadata when known and falling back to Android Emulator IDs (`"10"` / `"0"`
 * back, `"11"` / `"1"` front).
 * @ref LLP 0008#get-apicamera — Camera ID "10" is back and "11" is front
 */
export function resolveCameraFacing(
  cameraId: string,
  cameras: readonly CameraMetadata[] = [],
): CameraFacing | null {
  const known = cameras.find((camera) => camera.id === cameraId);
  if (known) {
    if (known.facing === "back" || known.facing === "front") return known.facing;
    return null;
  }
  if (cameraId === "10" || cameraId === "0") return "back";
  if (cameraId === "11" || cameraId === "1") return "front";
  return null;
}

function buildActiveCameras(
  ids: readonly string[],
  cameras: readonly CameraMetadata[],
): { activeCameras: ActiveCamera[]; activeFacing: CameraFacing | null } {
  const activeCameras: ActiveCamera[] = [];
  for (const id of ids) {
    const facing = resolveCameraFacing(id, cameras);
    if (facing) {
      activeCameras.push({ cameraId: id, facing });
    }
  }
  const activeFacing =
    activeCameras.length > 0 ? activeCameras[activeCameras.length - 1]!.facing : null;
  return { activeCameras, activeFacing };
}

/**
 * Parse `adb shell dumpsys media.camera` output to extract active camera IDs
 * from the `Active Camera Clients:` section. Returns `null` if the output does
 * not look like a valid `media.camera` dump so callers surface `inUse: null`
 * instead of falsely reporting idle.
 */
export function parseDumpsysMediaCamera(
  output: string,
  cameras: readonly CameraMetadata[] = [],
): CameraUsageReadResult | null {
  if (!output) return null;
  const activeHeaderMatch = /^[ \t]*Active Camera Clients:[ \t]*(.*)$/m.exec(output);
  if (!activeHeaderMatch) {
    if (/No active camera clients/i.test(output)) {
      return {
        inUse: false,
        activeCameraIds: [],
        activeCameras: [],
        activeFacing: null,
      };
    }
    return null;
  }

  const headerEndIndex = activeHeaderMatch.index + activeHeaderMatch[0].length;
  const inlineRest = activeHeaderMatch[1]?.trim() ?? "";
  let sectionText = inlineRest;
  if (inlineRest !== "[]" && !inlineRest.endsWith("]")) {
    const afterHeader = output.slice(headerEndIndex);
    const lines = afterHeader.split(/\r?\n/);
    const collected: string[] = [];
    let sawOpenBracket = inlineRest.includes("[");
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (trimmed === "[") {
        sawOpenBracket = true;
        continue;
      }
      if (trimmed === "]") {
        break;
      }
      if (
        !sawOpenBracket &&
        trimmed.length > 0 &&
        !line.startsWith(" ") &&
        !line.startsWith("\t")
      ) {
        break;
      }
      if (trimmed.startsWith("Allowed user IDs:") || trimmed.startsWith("Number of camera")) {
        break;
      }
      collected.push(line);
    }
    sectionText = `${inlineRest}\n${collected.join("\n")}`;
  }

  const activeCameraIds: string[] = [];
  const seen = new Set<string>();
  for (const match of sectionText.matchAll(/\bCamera ID:\s*([^\s,)]+)/g)) {
    const id = match[1]?.trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      activeCameraIds.push(id);
    }
  }
  const { activeCameras, activeFacing } = buildActiveCameras(activeCameraIds, cameras);
  return {
    inUse: activeCameraIds.length > 0,
    activeCameraIds,
    activeCameras,
    activeFacing,
  };
}

function defaultRunAdb(
  serial: string,
  args: string[],
  options: { timeout: number; signal?: AbortSignal },
): Promise<CameraWatcherAdbResult> {
  return execText("adb", ["-s", serial, ...args], {
    timeout: options.timeout,
    signal: options.signal,
    lane: "background",
  });
}

function defaultSpawnAdb(serial: string, args: string[]): CameraWatcherChild {
  return spawn("adb", ["-s", serial, ...args], {
    stdio: ["pipe", "pipe", "pipe"],
  }) as ChildProcessByStdio<Writable, Readable, Readable>;
}

/**
 * One-shot camera usage read via `adb shell dumpsys media.camera` for
 * `GET /api/camera` when no live `CameraWatcher` is running for `serial`.
 * Runs zero adb commands for non-emulator serials.
 * @ref LLP 0030#detection-of-an-app-that-uses-the-camera — one-shot fallback when no watcher is running
 */
export async function readCameraUsageOnce(
  serial: string,
  runtime: Pick<CameraWatcherRuntime, "runAdb"> = {},
  options: { timeoutMs?: number; signal?: AbortSignal; cameras?: readonly CameraMetadata[] } = {},
): Promise<CameraUsageReadResult> {
  if (!isEmulatorSerial(serial)) {
    return {
      inUse: null,
      activeCameraIds: [],
      activeCameras: [],
      activeFacing: null,
    };
  }
  const runAdb = runtime.runAdb ?? defaultRunAdb;
  try {
    const result = await runAdb(serial, ["shell", "dumpsys", "media.camera"], {
      timeout: options.timeoutMs ?? CAMERA_WATCHER_ADB_TIMEOUT_MS,
      signal: options.signal,
    });
    if (result.status !== 0 || result.error || result.timedOut) {
      return {
        inUse: null,
        activeCameraIds: [],
        activeCameras: [],
        activeFacing: null,
      };
    }
    const parsed = parseDumpsysMediaCamera(result.stdout, options.cameras);
    return (
      parsed ?? {
        inUse: null,
        activeCameraIds: [],
        activeCameras: [],
        activeFacing: null,
      }
    );
  } catch {
    return {
      inUse: null,
      activeCameraIds: [],
      activeCameras: [],
      activeFacing: null,
    };
  }
}

async function resolveDexInfo(
  dexPath: string,
  readDexBytes: (path: string) => Promise<Uint8Array>,
): Promise<{ path: string; remotePath: string }> {
  const useDefaultCache = dexPath === CAMERA_WATCHER_DEX_PATH && readDexBytes === readFile;
  if (useDefaultCache && cachedDefaultDex) return cachedDefaultDex;
  const compute = async () => {
    const bytes = await readDexBytes(dexPath);
    const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 12);
    return {
      path: dexPath,
      remotePath: `/data/local/tmp/serve-emu-camera-watcher-${hash}.dex`,
    };
  };
  if (!useDefaultCache) return compute();
  const pending = compute();
  cachedDefaultDex = pending;
  try {
    return await pending;
  } catch (error) {
    if (cachedDefaultDex === pending) cachedDefaultDex = null;
    throw error;
  }
}

function isMissingDexError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "EACCES";
}

function snapshotsEqual(a: CameraWatcherSnapshot, b: CameraWatcherSnapshot): boolean {
  if (
    a.mode !== b.mode ||
    a.inUse !== b.inUse ||
    a.activeFacing !== b.activeFacing ||
    a.physicalRotation !== b.physicalRotation
  ) {
    return false;
  }
  if (a.activeCameraIds.length !== b.activeCameraIds.length) return false;
  for (let i = 0; i < a.activeCameraIds.length; i += 1) {
    if (a.activeCameraIds[i] !== b.activeCameraIds[i]) return false;
  }
  if (a.activeCameras.length !== b.activeCameras.length) return false;
  for (let i = 0; i < a.activeCameras.length; i += 1) {
    if (
      a.activeCameras[i]!.cameraId !== b.activeCameras[i]!.cameraId ||
      a.activeCameras[i]!.facing !== b.activeCameras[i]!.facing
    ) {
      return false;
    }
  }
  if ((a.display === null) !== (b.display === null)) return false;
  if (
    a.display &&
    b.display &&
    (a.display.width !== b.display.width ||
      a.display.height !== b.display.height ||
      a.display.rotation !== b.display.rotation)
  ) {
    return false;
  }
  if (a.cameras.length !== b.cameras.length) return false;
  for (let i = 0; i < a.cameras.length; i += 1) {
    const ca = a.cameras[i]!;
    const cb = b.cameras[i]!;
    if (
      ca.id !== cb.id ||
      ca.facing !== cb.facing ||
      ca.sensorOrientation !== cb.sensorOrientation ||
      ca.activeArray?.width !== cb.activeArray?.width ||
      ca.activeArray?.height !== cb.activeArray?.height ||
      ca.fpsRanges.length !== cb.fpsRanges.length
    ) {
      return false;
    }
    for (let j = 0; j < ca.fpsRanges.length; j += 1) {
      if (
        ca.fpsRanges[j]![0] !== cb.fpsRanges[j]![0] ||
        ca.fpsRanges[j]![1] !== cb.fpsRanges[j]![1]
      ) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Host controller for the on-device `CameraWatcher` DEX helper with automatic
 * `dumpsys media.camera` fallback, bounded restart backoff, and host-side
 * debounce on `inUse: true -> false`.
 */
export class CameraWatcher {
  readonly serial: string;
  readonly #dexPath: string;
  readonly #readDexBytes: (path: string) => Promise<Uint8Array>;
  readonly #runAdb: NonNullable<CameraWatcherRuntime["runAdb"]>;
  readonly #spawnAdb: NonNullable<CameraWatcherRuntime["spawnAdb"]>;
  readonly #clock: CameraEngineClock;
  readonly #readyTimeoutMs: number;
  readonly #adbTimeoutMs: number;
  readonly #exitTimeoutMs: number;
  readonly #inUseDropDebounceMs: number;
  readonly #fallbackPollIntervalMs: number;
  readonly #maxRestarts: number;
  readonly #stableUptimeMs: number;
  readonly #restartBaseDelayMs: number;

  readonly #listeners = new Set<(snapshot: CameraWatcherSnapshot) => void>();
  readonly #initialWaiters = new Set<(snapshot: CameraWatcherSnapshot) => void>();
  readonly #rawInUseIds = new Set<string>();
  readonly #lifecycleAbort = new AbortController();

  #sensorMode: CameraWatcherSensorMode;
  #mode: CameraWatcherMode = "idle";
  #started = false;
  #disposed = false;
  #disposePromise: Promise<void> | null = null;
  #dexPermanentlyUnavailable = false;
  #initialReadResolved = false;

  #inUse: boolean | null = null;
  #activeCameraIds: string[] = [];
  #activeCameras: ActiveCamera[] = [];
  #activeFacing: CameraFacing | null = null;
  #physicalRotation: PhysicalRotation | null = null;
  #cameras: CameraMetadata[] = [];
  #display: DisplayMetadata | null = null;
  #lastEmittedSnapshot: CameraWatcherSnapshot;

  #activeChild: CameraWatcherChild | null = null;
  #activeChildExited = true;
  #activeChildExitPromise: Promise<void> | null = null;
  #childGeneration = 0;
  #readyAtMs: number | null = null;
  #consecutiveFailures = 0;

  #readyTimer: unknown = null;
  #dropDebounceTimer: unknown = null;
  #fallbackTimer: unknown = null;
  #fallbackPollInFlight = false;
  #restartTimer: unknown = null;

  constructor(options: CameraWatcherOptions) {
    this.serial = options.serial;
    this.#dexPath = options.runtime?.dexPath ?? CAMERA_WATCHER_DEX_PATH;
    this.#readDexBytes = options.runtime?.readDexBytes ?? readFile;
    this.#runAdb = options.runtime?.runAdb ?? defaultRunAdb;
    this.#spawnAdb = options.runtime?.spawnAdb ?? defaultSpawnAdb;
    this.#clock = options.runtime?.clock ?? SYSTEM_ENGINE_CLOCK;
    this.#readyTimeoutMs = options.readyTimeoutMs ?? CAMERA_WATCHER_READY_TIMEOUT_MS;
    this.#adbTimeoutMs = options.adbTimeoutMs ?? CAMERA_WATCHER_ADB_TIMEOUT_MS;
    this.#exitTimeoutMs = options.exitTimeoutMs ?? CAMERA_WATCHER_EXIT_TIMEOUT_MS;
    this.#inUseDropDebounceMs =
      options.inUseDropDebounceMs ?? CAMERA_WATCHER_IN_USE_DROP_DEBOUNCE_MS;
    this.#fallbackPollIntervalMs =
      options.fallbackPollIntervalMs ?? CAMERA_WATCHER_FALLBACK_POLL_MS;
    this.#maxRestarts = options.maxRestarts ?? CAMERA_WATCHER_MAX_RESTARTS;
    this.#stableUptimeMs = options.stableUptimeMs ?? CAMERA_WATCHER_STABLE_UPTIME_MS;
    this.#restartBaseDelayMs = options.restartBaseDelayMs ?? CAMERA_WATCHER_RESTART_BASE_MS;
    this.#sensorMode = options.sensorMode ?? "auto";
    if (options.onChange) this.#listeners.add(options.onChange);
    this.#lastEmittedSnapshot = this.getSnapshot();
  }

  getSnapshot(): CameraWatcherSnapshot {
    return {
      mode: this.#mode,
      inUse: this.#inUse,
      activeCameraIds: [...this.#activeCameraIds],
      activeCameras: this.#activeCameras.map((camera) => ({ ...camera })),
      activeFacing: this.#activeFacing,
      physicalRotation: this.#physicalRotation,
      cameras: this.#cameras.map((camera) => ({
        ...camera,
        activeArray: camera.activeArray ? { ...camera.activeArray } : null,
        fpsRanges: camera.fpsRanges.map(([lo, hi]) => [lo, hi] as const),
      })),
      display: this.#display ? { ...this.#display } : null,
    };
  }

  isDisposed(): boolean {
    return this.#disposed;
  }

  subscribe(listener: (snapshot: CameraWatcherSnapshot) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /**
   * Start the watcher (idempotent). Pushes/launches `CameraWatcher.dex` or
   * falls back automatically to `dumpsys media.camera` polling.
   */
  start(): void {
    if (this.#disposed || this.#started) return;
    this.#started = true;
    this.#setMode("starting");
    void this.#launchDex();
  }

  /**
   * Resolves once the watcher has completed its first authoritative read
   * (either the DEX `ready` event or the first fallback `dumpsys` poll), or
   * immediately if already ready or disposed.
   */
  waitUntilInitialRead(): Promise<CameraWatcherSnapshot> {
    if (this.#initialReadResolved || this.#disposed) {
      return Promise.resolve(this.getSnapshot());
    }
    return new Promise((resolve) => {
      this.#initialWaiters.add(resolve);
    });
  }

  /** Adjust accelerometer sensor gating at runtime (`"auto"` | `"on"` | `"off"`). */
  setSensorMode(mode: CameraWatcherSensorMode): void {
    this.#sensorMode = mode;
    if (this.#disposed || !this.#activeChild || this.#activeChildExited) return;
    const command =
      mode === "on" ? "SENSOR ON\n" : mode === "off" ? "SENSOR OFF\n" : "SENSOR AUTO\n";
    try {
      this.#activeChild.stdin.write(command);
    } catch {
      // Ignore write errors; process exit handler manages recovery.
    }
  }

  /** Cleanly stop the on-device helper and all fallback/debounce timers. Idempotent. */
  dispose(): Promise<void> {
    if (this.#disposePromise) return this.#disposePromise;
    this.#disposed = true;
    this.#lifecycleAbort.abort();
    this.#clearTimer("ready");
    this.#clearTimer("dropDebounce");
    this.#clearTimer("fallback");
    this.#clearTimer("restart");
    this.#mode = "disposed";
    this.#resolveInitialWaiters();
    this.#emitIfChanged();

    const child = this.#activeChild;
    const exitPromise = this.#activeChildExitPromise;
    this.#activeChild = null;
    this.#activeChildExitPromise = null;

    this.#disposePromise = this.#stopChildProcess(child, exitPromise, this.#activeChildExited);
    return this.#disposePromise;
  }

  async #launchDex(): Promise<void> {
    if (this.#disposed || this.#dexPermanentlyUnavailable) return;
    const generation = ++this.#childGeneration;

    let dexInfo: { path: string; remotePath: string };
    try {
      dexInfo = await resolveDexInfo(this.#dexPath, this.#readDexBytes);
    } catch (error) {
      if (this.#disposed || generation !== this.#childGeneration) return;
      if (isMissingDexError(error)) {
        this.#dexPermanentlyUnavailable = true;
        this.#enterFallback(false);
        return;
      }
      this.#handleDexFailure(generation);
      return;
    }

    if (this.#disposed || generation !== this.#childGeneration) return;

    const staged = await this.#ensureDexOnDevice(dexInfo.path, dexInfo.remotePath);
    if (this.#disposed || generation !== this.#childGeneration) return;
    if (!staged) {
      this.#handleDexFailure(generation);
      return;
    }

    const args = [
      "shell",
      `CLASSPATH=${dexInfo.remotePath} app_process / ${CAMERA_WATCHER_MAIN_CLASS} --sensor=${this.#sensorMode}`,
    ];

    let child: CameraWatcherChild;
    try {
      child = this.#spawnAdb(this.serial, args);
    } catch {
      this.#handleDexFailure(generation);
      return;
    }

    this.#activeChild = child;
    this.#activeChildExited = false;
    let readyReceived = false;
    let stdoutBuffer = "";
    let stderrText = "";

    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    this.#activeChildExitPromise = exitPromise;

    const onStdoutData = (chunk: Buffer | string) => {
      if (this.#disposed || generation !== this.#childGeneration) return;
      stdoutBuffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (stdoutBuffer.length > MAX_NDJSON_LINE_CHARS) {
        const lastNewline = stdoutBuffer.lastIndexOf("\n");
        stdoutBuffer = lastNewline >= 0 ? stdoutBuffer.slice(lastNewline + 1) : "";
      }
      let newlineIdx = stdoutBuffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = stdoutBuffer.slice(0, newlineIdx).replace(/\r$/, "");
        stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
        const event = parseCameraWatcherEvent(line);
        if (event) {
          if (event.type === "ready") {
            readyReceived = true;
          }
          this.#handleWatcherEvent(event);
        }
        newlineIdx = stdoutBuffer.indexOf("\n");
      }
    };

    const onStderrData = (chunk: Buffer | string) => {
      if (stderrText.length >= MAX_STDERR_CHARS) return;
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stderrText += text.slice(0, MAX_STDERR_CHARS - stderrText.length);
    };

    const onChildEnded = () => {
      if (this.#activeChild === child) {
        this.#activeChildExited = true;
      }
      child.stdout.off("data", onStdoutData);
      child.stderr.off("data", onStderrData);
      resolveExit();
      if (this.#disposed || generation !== this.#childGeneration) return;
      if (this.#activeChild === child) {
        this.#activeChild = null;
        this.#activeChildExitPromise = null;
      }
      this.#clearTimer("ready");
      if (readyReceived && this.#readyAtMs !== null) {
        const uptime = this.#clock.now() - this.#readyAtMs;
        if (uptime >= this.#stableUptimeMs) {
          this.#consecutiveFailures = 0;
        }
      }
      this.#readyAtMs = null;
      this.#handleDexFailure(generation);
    };

    child.stdout.on("data", onStdoutData);
    child.stderr.on("data", onStderrData);
    child.once("error", onChildEnded);
    child.once("exit", onChildEnded);

    this.#clearTimer("ready");
    this.#readyTimer = this.#clock.setTimeout(() => {
      this.#readyTimer = null;
      if (this.#disposed || generation !== this.#childGeneration || readyReceived) return;
      // Bump generation before killing so onChildEnded won't double-count the failure.
      const nextGen = ++this.#childGeneration;
      const timedOutChild = this.#activeChild;
      const timedOutExit = this.#activeChildExitPromise;
      const alreadyExited = this.#activeChildExited;
      this.#activeChild = null;
      this.#activeChildExitPromise = null;
      void this.#stopChildProcess(timedOutChild, timedOutExit, alreadyExited);
      this.#handleDexFailure(nextGen);
    }, this.#readyTimeoutMs);
  }

  async #ensureDexOnDevice(localPath: string, remotePath: string): Promise<boolean> {
    const signal = this.#lifecycleAbort.signal;
    try {
      const check = await this.#runAdb(this.serial, ["shell", `[ -f ${remotePath} ]`], {
        timeout: this.#adbTimeoutMs,
        signal,
      });
      if (check.status === 0 && !check.error && !check.timedOut) {
        return true;
      }
    } catch {
      return false;
    }

    if (this.#disposed) return false;
    const stagingPath = `${remotePath}.${process.pid}.${++tempStagingCounter}.tmp`;
    try {
      const push = await this.#runAdb(this.serial, ["push", localPath, stagingPath], {
        timeout: this.#adbTimeoutMs,
        signal,
      });
      if (push.status !== 0 || push.error || push.timedOut) {
        return false;
      }
      if (this.#disposed) {
        await this.#runAdb(this.serial, ["shell", `rm -f ${stagingPath}`], {
          timeout: this.#adbTimeoutMs,
        }).catch(() => {});
        return false;
      }
      const install = await this.#runAdb(
        this.serial,
        ["shell", `chmod 0444 ${stagingPath} && mv -f ${stagingPath} ${remotePath}`],
        { timeout: this.#adbTimeoutMs, signal },
      );
      if (install.status !== 0 || install.error || install.timedOut) {
        await this.#runAdb(this.serial, ["shell", `rm -f ${stagingPath}`], {
          timeout: this.#adbTimeoutMs,
        }).catch(() => {});
        return false;
      }
      return true;
    } catch {
      await this.#runAdb(this.serial, ["shell", `rm -f ${stagingPath}`], {
        timeout: this.#adbTimeoutMs,
      }).catch(() => {});
      return false;
    }
  }

  #handleWatcherEvent(event: CameraWatcherEvent): void {
    if (this.#disposed) return;
    switch (event.type) {
      case "ready": {
        this.#clearTimer("ready");
        this.#clearTimer("fallback");
        this.#clearTimer("restart");
        this.#clearTimer("dropDebounce");
        this.#readyAtMs = this.#clock.now();
        this.#mode = "dex";
        this.#cameras = event.cameras;
        if (event.display !== null) {
          this.#display = event.display;
        }
        if (event.physicalRotation !== null) {
          this.#physicalRotation = event.physicalRotation;
        }
        this.#rawInUseIds.clear();
        for (const id of event.inUseIds) {
          this.#rawInUseIds.add(id);
        }
        this.#publishActiveIds(Array.from(this.#rawInUseIds));
        this.#initialReadResolved = true;
        this.#resolveInitialWaiters();
        this.#emitIfChanged();
        break;
      }
      case "camera": {
        if (!event.available) {
          this.#rawInUseIds.add(event.id);
          // 0 ms delay on false -> true (or switching to a new camera).
          this.#clearTimer("dropDebounce");
          this.#publishActiveIds(Array.from(this.#rawInUseIds));
          this.#emitIfChanged();
        } else {
          this.#rawInUseIds.delete(event.id);
          if (this.#rawInUseIds.size > 0) {
            this.#clearTimer("dropDebounce");
            this.#publishActiveIds(Array.from(this.#rawInUseIds));
            this.#emitIfChanged();
          } else if (this.#inUse === true && this.#inUseDropDebounceMs > 0) {
            if (this.#dropDebounceTimer === null) {
              this.#dropDebounceTimer = this.#clock.setTimeout(() => {
                this.#dropDebounceTimer = null;
                if (this.#disposed || this.#rawInUseIds.size > 0) return;
                this.#publishActiveIds([]);
                this.#emitIfChanged();
              }, this.#inUseDropDebounceMs);
            }
          } else {
            this.#clearTimer("dropDebounce");
            this.#publishActiveIds([]);
            this.#emitIfChanged();
          }
        }
        break;
      }
      case "rotation": {
        this.#physicalRotation = event.physicalRotation;
        this.#emitIfChanged();
        break;
      }
      case "display": {
        this.#display = {
          width: event.width,
          height: event.height,
          rotation: event.rotation,
        };
        this.#emitIfChanged();
        break;
      }
    }
  }

  #handleDexFailure(generation: number): void {
    if (this.#disposed || generation !== this.#childGeneration) return;
    this.#consecutiveFailures += 1;
    const scheduleRestart =
      !this.#dexPermanentlyUnavailable && this.#consecutiveFailures <= this.#maxRestarts;
    this.#enterFallback(scheduleRestart);
  }

  #enterFallback(scheduleRestart: boolean): void {
    if (this.#disposed) return;
    this.#setMode("fallback");
    this.#startFallbackPolling();

    if (scheduleRestart && this.#restartTimer === null) {
      const attemptIndex = Math.max(0, this.#consecutiveFailures - 1);
      const delayMs = Math.min(
        this.#restartBaseDelayMs * 3 ** attemptIndex,
        CAMERA_WATCHER_RESTART_MAX_MS,
      );
      this.#restartTimer = this.#clock.setTimeout(() => {
        this.#restartTimer = null;
        if (this.#disposed || this.#dexPermanentlyUnavailable) return;
        void this.#launchDex();
      }, delayMs);
    }
  }

  #startFallbackPolling(): void {
    if (this.#disposed || this.#fallbackPollInFlight || this.#fallbackTimer !== null) return;
    void this.#runFallbackPoll();
  }

  async #runFallbackPoll(): Promise<void> {
    if (this.#disposed || this.#mode !== "fallback" || this.#fallbackPollInFlight) return;
    this.#fallbackPollInFlight = true;
    try {
      const usage = await readCameraUsageOnce(
        this.serial,
        { runAdb: this.#runAdb },
        {
          timeoutMs: this.#adbTimeoutMs,
          signal: this.#lifecycleAbort.signal,
          cameras: this.#cameras,
        },
      );
      if (this.#disposed || this.#mode !== "fallback") return;
      this.#clearTimer("dropDebounce");
      this.#rawInUseIds.clear();
      if (usage.inUse === null) {
        this.#inUse = null;
        this.#activeCameraIds = [];
        this.#activeCameras = [];
        this.#activeFacing = null;
      } else {
        for (const id of usage.activeCameraIds) {
          this.#rawInUseIds.add(id);
        }
        this.#inUse = usage.inUse;
        this.#activeCameraIds = [...usage.activeCameraIds];
        this.#activeCameras = usage.activeCameras.map((camera) => ({ ...camera }));
        this.#activeFacing = usage.activeFacing;
      }
      this.#initialReadResolved = true;
      this.#resolveInitialWaiters();
      this.#emitIfChanged();
    } finally {
      this.#fallbackPollInFlight = false;
      if (!this.#disposed && this.#mode === "fallback" && this.#fallbackTimer === null) {
        this.#fallbackTimer = this.#clock.setTimeout(() => {
          this.#fallbackTimer = null;
          void this.#runFallbackPoll();
        }, this.#fallbackPollIntervalMs);
      }
    }
  }

  #publishActiveIds(ids: string[]): void {
    const { activeCameras, activeFacing } = buildActiveCameras(ids, this.#cameras);
    this.#inUse = ids.length > 0;
    this.#activeCameraIds = ids;
    this.#activeCameras = activeCameras;
    this.#activeFacing = activeFacing;
  }

  #setMode(mode: CameraWatcherMode): void {
    if (this.#mode === mode) return;
    this.#mode = mode;
    this.#emitIfChanged();
  }

  #resolveInitialWaiters(): void {
    if (this.#initialWaiters.size === 0) return;
    const snapshot = this.getSnapshot();
    const waiters = Array.from(this.#initialWaiters);
    this.#initialWaiters.clear();
    for (const resolve of waiters) {
      resolve(snapshot);
    }
  }

  #emitIfChanged(): void {
    const next = this.getSnapshot();
    if (snapshotsEqual(this.#lastEmittedSnapshot, next)) return;
    this.#lastEmittedSnapshot = next;
    for (const listener of Array.from(this.#listeners)) {
      try {
        listener(next);
      } catch {
        // Isolate subscriber errors so one listener cannot break watcher updates.
      }
    }
  }

  async #stopChildProcess(
    child: CameraWatcherChild | null,
    exitPromise: Promise<void> | null,
    alreadyExited: boolean,
  ): Promise<void> {
    if (!child || alreadyExited) return;
    try {
      child.stdin.write("STOP\n");
      child.stdin.end();
    } catch {
      // Ignore broken stdin pipe.
    }
    if (!exitPromise) {
      try {
        child.kill("SIGKILL");
      } catch {}
      return;
    }

    let timerHandle: unknown = null;
    const timedOut = new Promise<boolean>((resolve) => {
      timerHandle = this.#clock.setTimeout(() => {
        timerHandle = null;
        resolve(true);
      }, this.#exitTimeoutMs);
    });
    const didTimeout = await Promise.race([exitPromise.then(() => false), timedOut]);
    if (timerHandle !== null) {
      this.#clock.clearTimeout(timerHandle);
      timerHandle = null;
    }
    if (didTimeout) {
      try {
        child.kill("SIGKILL");
      } catch {}
      await exitPromise;
    }
  }

  #clearTimer(kind: "ready" | "dropDebounce" | "fallback" | "restart"): void {
    if (kind === "ready" && this.#readyTimer !== null) {
      this.#clock.clearTimeout(this.#readyTimer);
      this.#readyTimer = null;
    } else if (kind === "dropDebounce" && this.#dropDebounceTimer !== null) {
      this.#clock.clearTimeout(this.#dropDebounceTimer);
      this.#dropDebounceTimer = null;
    } else if (kind === "fallback" && this.#fallbackTimer !== null) {
      this.#clock.clearTimeout(this.#fallbackTimer);
      this.#fallbackTimer = null;
    } else if (kind === "restart" && this.#restartTimer !== null) {
      this.#clock.clearTimeout(this.#restartTimer);
      this.#restartTimer = null;
    }
  }
}

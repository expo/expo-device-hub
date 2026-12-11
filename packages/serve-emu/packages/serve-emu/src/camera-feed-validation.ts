/**
 * Shared types, constants, errors, INI formatting/parsing, JPEG SOI/EOI checks,
 * and host webcam ID validation for Android Emulator `environment` camera mode.
 * @ref LLP 0030#feed-engine-rules — rules 5 and 11 (JPEG markers, fixed INI keys, webcam IDs)
 * @ref LLP 0008#webcam-ids — host webcam ID syntax validation
 */

import type {
  ActiveCamera,
  CameraMetadata,
  DisplayMetadata,
  PhysicalRotation,
} from "./camera-watcher.ts";
import type { CameraFacing } from "./shared/api-contracts.ts";

export type EmulatorVersion = readonly [number, number, number];

/**
 * First Android Emulator release that supports `-camera-* environment` and
 * `VirtualSceneService/reloadEnvironment`.
 * @ref LLP 0030#emulator-version-and-fallback — environment mode requires 36.6.11 or later
 */
export const MIN_ENVIRONMENT_CAMERA_VERSION: EmulatorVersion = [36, 6, 11];

export function emulatorVersionSupportsEnvironment(version: EmulatorVersion | null): boolean {
  if (!version) return false;
  const [major, minor, patch] = version;
  const [minMajor, minMinor, minPatch] = MIN_ENVIRONMENT_CAMERA_VERSION;
  if (major !== minMajor) return major > minMajor;
  if (minor !== minMinor) return minor > minMinor;
  return patch >= minPatch;
}

export type CameraMode = "environment" | "imagefile" | null;

export type CameraSourceKind = "placeholder" | "image" | "video" | "browser" | "webcam";

export type CameraSourceSpec =
  | { kind: "placeholder" }
  | { kind: "image" }
  | { kind: "video" }
  | { kind: "webcam"; id: string };

export type CameraErrorCode =
  | "bad-message"
  | "bad-frame"
  | "not-owner"
  | "live-unsupported"
  | "emulator-restart-required"
  | "no-image"
  | "no-video"
  | "unknown-webcam"
  | "reload-failed"
  | "unavailable";

export type CameraStoppedReason = "replaced" | "stopped" | "shutdown";

export type HostWebcam = {
  id: string;
  name: string;
};

export type CameraEngineClock = {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
};

export type ReloadEnvironmentClient = {
  reloadEnvironment(environmentConfig: string, signal?: AbortSignal): Promise<boolean>;
  onSessionError?(listener: (error: Error) => void): () => void;
  close(): void;
};

export type CameraEngineState = {
  serial: string;
  source: CameraSourceKind;
  webcamId: string | null;
  ownerId: string | null;
  streaming: boolean;
  liveSupported: boolean;
  inUse: boolean | null;
  activeCameras: readonly ActiveCamera[];
  activeFacing: CameraFacing | null;
  physicalRotation: PhysicalRotation | null;
  cameras: readonly CameraMetadata[];
  display: DisplayMetadata | null;
  storedImagePath: string | null;
  storedVideoPath: string | null;
};

export type CameraEngineListeners = {
  onOwnerStopped?: (ownerId: string, reason: CameraStoppedReason) => void;
  onOwnerError?: (ownerId: string, code: CameraErrorCode, message: string) => void;
  onStateChange?: (state: CameraEngineState) => void;
};

export type CameraCapability = {
  serial: string;
  supported: boolean;
  mode: CameraMode;
  wiredAtLaunch: boolean;
  liveSupported: boolean;
  emulatorRestartRequired: boolean;
  launchArgs: string[];
};

export type RemoveEngineFilesOptions = {
  keepPlaceholder?: boolean;
};

export type DisposeCameraOptions = RemoveEngineFilesOptions & {
  skipFileCleanup?: boolean;
  waitBeforeCleanup?: Promise<void>;
};

export type CameraModeReadResult = {
  mode: CameraMode;
  authoritative: boolean;
  avdDir?: string | null;
};

export type CameraMutationOptions = {
  /**
   * Optional session guard invoked after async waits and at the reload queue's
   * commit point before mutating state or sending `reloadEnvironment`. Errors
   * thrown here propagate unwrapped so hosts can map session-changed errors.
   */
  beforeCommit?: () => void;
};

export type StoredCameraImage = {
  path: string;
  seq: number;
};

export const MAX_CAMERA_WS_FRAME_BYTES = 2 * 1024 * 1024;
export const MAX_WEBCAM_ID_LENGTH = 256;
export const DEFAULT_LIVE_CAMERA_MAX_FPS = 15;
export const DEFAULT_LIVE_SLOT_COUNT = 3;
export const CAMERA_STREAMING_STALE_MS = 2_000;

const WEBCAM_LIST_LINE_PATTERN =
  /Camera '(.+)' can be specified by label as '[^']+' or by id as '([^']+)'/;
const WEBCAM_LIST_LEGACY_PATTERN = /Camera '([^']+)' is connected to device '([^']+)'/;

export const SYSTEM_ENGINE_CLOCK: CameraEngineClock = {
  now: () => performance.now(),
  setTimeout: (callback, delayMs) => {
    const timer = setTimeout(callback, Math.max(0, Math.ceil(delayMs)));
    timer.unref?.();
    return timer;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

function defaultStatusForCameraError(code: CameraErrorCode): number {
  switch (code) {
    case "bad-message":
    case "bad-frame":
    case "unknown-webcam":
      return 400;
    case "live-unsupported":
    case "emulator-restart-required":
    case "no-image":
    case "no-video":
    case "not-owner":
      return 409;
    case "reload-failed":
    case "unavailable":
      return 502;
  }
}

export class CameraEngineError extends Error {
  readonly code: CameraErrorCode;
  readonly status: number;

  constructor(code: CameraErrorCode, message: string, status?: number) {
    super(message);
    this.name = "CameraEngineError";
    this.code = code;
    this.status = status ?? defaultStatusForCameraError(code);
  }
}

export function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Build `environment.ini` text using only the fixed `version = 1` and optional
 * `scene.mode` keys. Refuses any control characters so no value can inject
 * extra ini lines.
 * @ref LLP 0030#feed-engine-rules — rule 11: clients never supply ini text or paths
 */
export function buildEnvironmentIni(sceneMode?: string): string {
  if (sceneMode === undefined) return "version = 1\n";
  if (sceneMode.length === 0 || sceneMode.trim() !== sceneMode) {
    throw new CameraEngineError(
      "unavailable",
      "camera environment.ini value must be non-empty without surrounding whitespace",
    );
  }
  if (hasControlCharacters(sceneMode)) {
    throw new CameraEngineError(
      "unavailable",
      "camera environment.ini value contains a control character",
    );
  }
  return `version = 1\nscene.mode = ${sceneMode}\n`;
}

/** Minimal `key = value` INI reader. The emulator writes one pair per line. */
export function parseIniValues(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    if (!key) continue;
    values.set(key, line.slice(separator + 1).trim());
  }
  return values;
}

/**
 * Validate a live JPEG frame without decoding it: must be at least 4 bytes,
 * start with SOI (`FF D8`), and end with EOI (`FF D9`). Bytes after `FF D9`
 * fail the check.
 * @ref LLP 0030#feed-engine-rules — rule 5: reject truncated or corrupt JPEGs before reload
 */
export function isValidJpegFrame(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[bytes.length - 2] === 0xff &&
    bytes[bytes.length - 1] === 0xd9
  );
}

/**
 * Validate host webcam ID syntax: non-empty string without leading/trailing
 * whitespace, at most 256 chars, no control characters (U+0000..U+001F, U+007F).
 * @ref LLP 0008#webcam-ids — syntax guard before checking host webcam list
 */
export function isValidWebcamIdSyntax(id: unknown): id is string {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    id.trim() === id &&
    id.length <= MAX_WEBCAM_ID_LENGTH &&
    !hasControlCharacters(id)
  );
}

/** Parse `emulator -webcam-list` output into deduplicated `{ id, name }` entries (raw IDs, never `webcam0`). */
export function parseEmulatorWebcamList(output: string): HostWebcam[] {
  const webcams: HostWebcam[] = [];
  const seenIds = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    let id: string;
    let name: string;
    const match = line.match(WEBCAM_LIST_LINE_PATTERN);
    if (match) {
      name = match[1]!;
      id = match[2]!;
    } else {
      const legacyMatch = line.match(WEBCAM_LIST_LEGACY_PATTERN);
      if (!legacyMatch) continue;
      id = legacyMatch[2]!;
      name = legacyMatch[2]!;
    }
    if (!isValidWebcamIdSyntax(id) || seenIds.has(id)) continue;
    seenIds.add(id);
    webcams.push({ id, name });
  }
  return webcams;
}

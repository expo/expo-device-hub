import {
  type DeviceActiveCamera,
  type DeviceCameraFacing,
  type DeviceCameraFeed,
  type DeviceCameraMode,
  type DeviceCameraSourceKind,
  type DeviceCameraStatus,
} from "./types";

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseFeed(
  payload: unknown,
  imageUrl: (facing: DeviceCameraFacing, digest: string | null) => string,
): DeviceCameraFeed | null {
  const data = asRecord(payload);
  if (!data) return null;
  const facing = data.facing;
  if (facing !== "back" && facing !== "front") return null;
  const placeholder = data.placeholder;
  const present = data.present;
  if (typeof placeholder !== "boolean" || typeof present !== "boolean") return null;
  const digest = typeof data.digest === "string" ? data.digest : null;
  return {
    facing,
    placeholder,
    width: finiteNumber(data.width),
    height: finiteNumber(data.height),
    bytes: finiteNumber(data.bytes),
    imageUrl: present ? imageUrl(facing, digest) : null,
  };
}

/** One accepted `/api/camera` payload. */
export interface AndroidCameraRead {
  supported: boolean;
  status: DeviceCameraStatus;
  /** The payload has no live fields, so it came from a serve-emu older than the live camera. */
  olderServer: boolean;
}

const CAMERA_MODES: readonly DeviceCameraMode[] = ["environment", "imagefile"];
const CAMERA_SOURCE_KINDS: readonly DeviceCameraSourceKind[] = [
  "placeholder",
  "image",
  "video",
  "browser",
  "webcam",
];

function parseActiveCameras(value: unknown): DeviceActiveCamera[] {
  if (!Array.isArray(value)) return [];
  const cameras: DeviceActiveCamera[] = [];
  for (const entry of value) {
    const data = asRecord(entry);
    if (!data || typeof data.cameraId !== "string") continue;
    if (data.facing !== "back" && data.facing !== "front") continue;
    cameras.push({ cameraId: data.cameraId, facing: data.facing });
  }
  return cameras;
}

function parseRotation(value: unknown): DeviceCameraStatus["physicalRotation"] {
  return value === 0 || value === 1 || value === 2 || value === 3 ? value : null;
}

/** Without a live source, `source` says whether any feed holds a custom image. */
function stillImageSource(feeds: readonly DeviceCameraFeed[]): DeviceCameraSourceKind {
  return feeds.some((feed) => feed.imageUrl !== null && !feed.placeholder)
    ? "image"
    : "placeholder";
}

/**
 * The `camera` object of `GET /api/camera` and of a `camera-status` message.
 *
 * An older serve-emu sends only `serial`, `supported`, `wiredAtLaunch`, `launchArgs`, and
 * `feeds`. Each missing live field takes the value that the contract gives for that case.
 * @ref LLP 0008#get-apicamera — the fallback values for a response from an older serve-emu
 */
export function parseAndroidCameraObject(
  payload: unknown,
  imageUrl: (facing: DeviceCameraFacing, digest: string | null) => string,
): AndroidCameraRead | null {
  const camera = asRecord(payload);
  if (!camera) return null;
  const supported = camera.supported;
  const wiredAtLaunch = camera.wiredAtLaunch;
  if (typeof supported !== "boolean" || typeof wiredAtLaunch !== "boolean") return null;
  if (!Array.isArray(camera.feeds)) return null;

  const feeds = camera.feeds
    .map((feed) => parseFeed(feed, imageUrl))
    .filter((feed): feed is DeviceCameraFeed => feed !== null);

  const hasMode = Object.hasOwn(camera, "mode") && camera.mode !== undefined;
  const mode = CAMERA_MODES.find((value) => value === camera.mode) ?? null;
  const source =
    CAMERA_SOURCE_KINDS.find((value) => value === camera.source) ?? stillImageSource(feeds);
  const liveSupported = camera.liveSupported === true;
  return {
    supported,
    olderServer: !hasMode,
    status: {
      wiredAtLaunch,
      feeds,
      mode: hasMode ? mode : wiredAtLaunch ? "imagefile" : null,
      liveSupported,
      emulatorRestartRequired: camera.emulatorRestartRequired === true,
      source,
      webcamId:
        source === "webcam" && typeof camera.webcamId === "string" && camera.webcamId.length > 0
          ? camera.webcamId
          : null,
      streaming: camera.streaming === true,
      inUse: typeof camera.inUse === "boolean" ? camera.inUse : null,
      activeCameras: parseActiveCameras(camera.activeCameras),
      physicalRotation: parseRotation(camera.physicalRotation),
    },
  };
}

export function parseAndroidCameraStatus(
  payload: unknown,
  imageUrl: (facing: DeviceCameraFacing, digest: string | null) => string,
): AndroidCameraRead | null {
  const data = asRecord(payload);
  if (!data || data.ok !== true) return null;
  return parseAndroidCameraObject(data.camera, imageUrl);
}

export function androidCameraImagePath(facing: DeviceCameraFacing, digest: string | null): string {
  const path = `/api/camera/image?facing=${facing}`;
  return digest === null ? path : `${path}&v=${encodeURIComponent(digest)}`;
}

export function androidCameraErrorMessage(status: number, payload: unknown): string {
  const data = asRecord(payload);
  if (data && typeof data.error === "string") return data.error;
  return `Camera update failed (${status})`;
}

/**
 * A status read that overlaps a write is stale for that facing, so the written feed stays.
 *
 * Outside `environment` mode, `source` follows the feeds, so it is derived again from the
 * merged feeds. Otherwise a stale `placeholder` would sit next to a held custom image.
 * @ref LLP 0008#get-apicamera — `source` is `image` or `placeholder` from the stored image
 */
export function keepPendingCameraFeeds(
  current: DeviceCameraStatus | null,
  next: DeviceCameraStatus,
  pendingFacings: ReadonlySet<DeviceCameraFacing>,
): DeviceCameraStatus {
  if (pendingFacings.size === 0 || !current) return next;
  const feeds = next.feeds.map((feed) =>
    pendingFacings.has(feed.facing)
      ? (current.feeds.find((held) => held.facing === feed.facing) ?? feed)
      : feed,
  );
  return {
    ...next,
    feeds,
    source: next.mode === "environment" ? next.source : stillImageSource(feeds),
  };
}

/** Every camera facing a feed can drive. */
export const CAMERA_FACINGS: readonly DeviceCameraFacing[] = ["back", "front"];

/**
 * Facings a status read must not overwrite.
 *
 * A read is stale for a facing when a write was pending as the read started, is
 * pending now, or started and finished while the read was in flight. The version
 * counters catch that last case, which neither pending set sees.
 */
export function staleCameraFacings(
  pendingAtStart: ReadonlySet<DeviceCameraFacing>,
  pendingNow: ReadonlySet<DeviceCameraFacing>,
  versionsAtStart: Readonly<Record<DeviceCameraFacing, number>>,
  versionsNow: Readonly<Record<DeviceCameraFacing, number>>,
): ReadonlySet<DeviceCameraFacing> {
  const stale = new Set([...pendingAtStart, ...pendingNow]);
  for (const facing of CAMERA_FACINGS) {
    if (versionsAtStart[facing] !== versionsNow[facing]) stale.add(facing);
  }
  return stale;
}

/** Camera state held by the viewer between reads. */
export interface AndroidCameraState {
  status: DeviceCameraStatus | null;
  supported: boolean;
  olderServer: boolean;
}

export const NO_ANDROID_CAMERA: AndroidCameraState = {
  status: null,
  supported: false,
  olderServer: false,
};

/**
 * Fold one `/api/camera` read into the held state.
 *
 * A failed or unreadable read keeps the last good state, so a transient error
 * does not hide the camera controls. Only an accepted payload turns support off.
 */
export function applyCameraRead(
  state: AndroidCameraState,
  read: AndroidCameraRead | null,
  pendingFacings: ReadonlySet<DeviceCameraFacing>,
): AndroidCameraState {
  if (!read) return state;
  return {
    status: keepPendingCameraFeeds(state.status, read.status, pendingFacings),
    supported: read.supported,
    olderServer: read.olderServer,
  };
}

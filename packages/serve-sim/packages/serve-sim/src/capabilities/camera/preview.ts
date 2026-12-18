import { basename, sep } from "path";
import { redactAbsolutePaths, redactHostProcessIds } from "../../host-actions-utils";
import { ConfinedPath, UPLOAD_ROOT } from "../../host-paths";
import { readCameraStatus } from "./helper";
import { keepCameraActionStreamSelection } from "./stream-selection";

export { cameraActionStreamSelection } from "./stream-selection";

// What a remote viewer gets of the camera helper's state: `GET /helper/<udid>/camera/status`
// and the `camera.*` host actions. The CLI on the host prints the helper's reply as it is.
// @ref LLP 0003#camera-actions — remote viewers receive allowlisted camera fields only

function sanitizeCameraArgForPreview(arg: string, source: unknown): string {
  if (!arg) return arg;
  // A webcam source stores a device name or ID, not a filesystem path.
  if (source === "webcam") return arg;
  const parsed = ConfinedPath.safeParse(arg);
  if (parsed.success && parsed.data.startsWith(UPLOAD_ROOT + sep)) {
    return parsed.data;
  }
  return basename(arg);
}

// `pid`, `helperPid`, `shm`, `initialError` (on status), and `streamSelection` are omitted for
// remote viewers. `streamSelection` stays in serve-sim via `cameraActionStreamSelection`.
const STATE_FIELDS = [
  "udid",
  "alive",
  "ok",
  "connected",
  "source",
  "mirror",
  "frameSeq",
  "ringBusyDrops",
  "streamRejectedFrames",
  "surfacesInUse",
  "protocol",
  "helperRevision",
  "bundleIds",
] as const;

const STATUS_TEXT_FIELDS = ["error"] as const;
const ACTION_FIELDS = ["enabled", "stopped", "present", "hotSwapped", "helperRelaunched"] as const;
const ACTION_TEXT_FIELDS = [...STATUS_TEXT_FIELDS, "initialError"] as const;

function redactForViewer(text: string, knownPaths: readonly string[] = []): string {
  return redactHostProcessIds(redactAbsolutePaths(text, knownPaths));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pickForPreview(
  reply: Record<string, unknown>,
  fields: readonly string[],
  textFields: readonly string[],
  knownPaths: readonly string[] = [],
): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const field of fields) {
    if (reply[field] !== undefined) safe[field] = reply[field];
  }
  if (typeof reply.arg === "string") {
    safe.arg = sanitizeCameraArgForPreview(reply.arg, reply.source);
  } else if (reply.arg === null) {
    safe.arg = null;
  }
  for (const field of textFields) {
    const text = reply[field];
    if (typeof text === "string") safe[field] = redactForViewer(text, knownPaths);
  }
  return safe;
}

function cameraStatusForPreview(reply: Record<string, unknown>): Record<string, unknown> {
  return pickForPreview(reply, STATE_FIELDS, STATUS_TEXT_FIELDS);
}

export async function readCameraStatusForPreview(
  udid: string,
): Promise<{ udid: string; alive: boolean }> {
  const status = await readCameraStatus(udid);
  return { ...cameraStatusForPreview(status), udid: status.udid, alive: status.alive };
}

function requestedUdid(params: unknown): string | undefined {
  const udid = isRecord(params) ? params.udid : undefined;
  return typeof udid === "string" && udid !== "" ? udid : undefined;
}

function requestedFilePaths(params: unknown): string[] {
  const target = isRecord(params) ? params.target : undefined;
  if (typeof target !== "string" || !target) return [];
  const parsed = ConfinedPath.safeParse(target);
  return parsed.success ? [target, parsed.data] : [target];
}

function committedStreamSelection(action: string, stdout: string): number | undefined {
  if (action !== "camera.enable" && action !== "camera.inject" && action !== "camera.switch") {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(stdout);
    const value = isRecord(parsed) ? parsed.streamSelection : undefined;
    return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeCameraActionStdout(
  action: string,
  stdout: string,
  knownPaths: readonly string[],
  clientUdid: string | undefined,
): string {
  if (!stdout) return stdout;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return redactForViewer(stdout, knownPaths);
  }
  if (!isRecord(parsed)) return redactForViewer(stdout, knownPaths);
  const safe =
    action === "camera.status"
      ? cameraStatusForPreview(parsed)
      : pickForPreview(parsed, [...STATE_FIELDS, ...ACTION_FIELDS], ACTION_TEXT_FIELDS, knownPaths);
  if (
    clientUdid !== undefined &&
    typeof safe.udid === "string" &&
    safe.udid.toUpperCase() === clientUdid.toUpperCase()
  ) {
    safe.udid = clientUdid;
  }
  return `${JSON.stringify(safe)}${stdout.endsWith("\n") ? "\n" : ""}`;
}

export function cameraActionResultForPreview<
  T extends { stdout: string; stderr: string; exitCode: number },
>(action: string, params: unknown, result: T): T {
  const knownPaths = requestedFilePaths(params);
  const safe = {
    ...result,
    stdout: sanitizeCameraActionStdout(action, result.stdout, knownPaths, requestedUdid(params)),
    stderr: redactForViewer(result.stderr, knownPaths),
  };
  const selection =
    result.exitCode === 0 ? committedStreamSelection(action, result.stdout) : undefined;
  if (selection !== undefined) keepCameraActionStreamSelection(safe, selection);
  return safe;
}

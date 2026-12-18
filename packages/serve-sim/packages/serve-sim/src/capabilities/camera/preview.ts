import { basename, sep } from "path";
import { redactAbsolutePaths, redactHostProcessIds } from "../../host-actions-utils";
import { ConfinedPath, UPLOAD_ROOT } from "../../host-paths";
import { readCameraStatus } from "./helper";

// What a remote viewer gets of the camera helper's state: `GET /helper/<udid>/camera/status`
// and the `camera.status` host action. The CLI on the host prints the helper's reply as it is.
// @ref LLP 0003#camera-actions — remote viewers receive allowlisted camera status fields only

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

// `pid`, `helperPid`, `initialError`, and `streamSelection` are omitted for remote viewers.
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

function redactForViewer(text: string): string {
  return redactHostProcessIds(redactAbsolutePaths(text));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cameraStatusForPreview(reply: Record<string, unknown>): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const field of STATE_FIELDS) {
    if (reply[field] !== undefined) safe[field] = reply[field];
  }
  if (typeof reply.arg === "string") {
    safe.arg = sanitizeCameraArgForPreview(reply.arg, reply.source);
  } else if (reply.arg === null) {
    safe.arg = null;
  }
  for (const field of STATUS_TEXT_FIELDS) {
    const text = reply[field];
    if (typeof text === "string") safe[field] = redactForViewer(text);
  }
  return safe;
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

function sanitizeCameraStatusStdout(stdout: string, clientUdid: string | undefined): string {
  if (!stdout) return stdout;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return redactForViewer(stdout);
  }
  if (!isRecord(parsed)) return redactForViewer(stdout);
  const safe = cameraStatusForPreview(parsed);
  if (
    clientUdid !== undefined &&
    typeof safe.udid === "string" &&
    safe.udid.toUpperCase() === clientUdid.toUpperCase()
  ) {
    safe.udid = clientUdid;
  }
  return `${JSON.stringify(safe)}${stdout.endsWith("\n") ? "\n" : ""}`;
}

export function cameraStatusActionResultForPreview<
  T extends { stdout: string; stderr: string; exitCode: number },
>(params: unknown, result: T): T {
  return {
    ...result,
    stdout: sanitizeCameraStatusStdout(result.stdout, requestedUdid(params)),
    stderr: redactForViewer(result.stderr),
  };
}

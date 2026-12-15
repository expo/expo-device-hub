import { basename, sep } from "path";
import { redactAbsolutePaths } from "../../host-actions-utils";
import { ConfinedPath, UPLOAD_ROOT } from "../../host-paths";
import { readMicStatus } from "./helper";

// What a remote viewer gets of the mic helper's state: `GET /helper/<udid>/mic/status` and the
// `mic.*` host actions. The CLI on the host prints the helper's reply as it is.
// @ref LLP 0026#ios-cli-host-actions-and-status — rule 2: a remote viewer gets the listed fields only

/**
 * Keeps the whole path only for a file that a client staged under UPLOAD_ROOT: the client sent
 * that path itself. Every other path (a file that the CLI named, a simulator container) keeps
 * only its file name.
 */
function sanitizeMicArgForPreview(arg: string): string {
  if (!arg) return arg;
  const parsed = ConfinedPath.safeParse(arg);
  if (parsed.success && parsed.data.startsWith(UPLOAD_ROOT + sep)) {
    return parsed.data;
  }
  return basename(arg);
}

// The helper's state. `pid`, `helperPid` and `helperInstance` are not here: a viewer needs no
// process of the host, and `helperInstance` is the secret part of the stream selection token.
// `initialError` is not here: only serve-sim reads it, when it starts a helper.
const STATE_FIELDS = [
  "udid",
  "alive",
  "ok",
  "connected",
  "source",
  "playbackState",
  "loop",
  "writeFrame",
  "hookHealth",
  "hookHealthError",
  "protocol",
  "helperRevision",
] as const;
// Free text that can contain a path of the host.
const STATUS_TEXT_FIELDS = ["error", "playbackError"] as const;

// What the `--quiet` output of `mic enable`, `switch`, `play` and `disable` adds. Only the
// client whose action selected the stream gets the token of that selection.
const ACTION_FIELDS = ["enabled", "stopped", "present", "helperRelaunched", "streamSelection"];
const ACTION_TEXT_FIELDS = [...STATUS_TEXT_FIELDS, "initialError"];

function pickForPreview(
  reply: Record<string, unknown>,
  fields: readonly string[],
  textFields: readonly string[],
): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const field of fields) {
    if (reply[field] !== undefined) safe[field] = reply[field];
  }
  // `mic enable --quiet` prints `arg: null` for a source that has no file.
  if (typeof reply.arg === "string") safe.arg = sanitizeMicArgForPreview(reply.arg);
  else if (reply.arg === null) safe.arg = null;
  for (const field of textFields) {
    const text = reply[field];
    if (typeof text === "string") safe[field] = redactAbsolutePaths(text);
  }
  return safe;
}

/** The fields of a mic status that a remote viewer can read. */
function micStatusForPreview(status: Record<string, unknown>): Record<string, unknown> {
  return pickForPreview(status, STATE_FIELDS, STATUS_TEXT_FIELDS);
}

export async function readMicStatusForPreview(
  udid: string,
): Promise<{ udid: string; alive: boolean }> {
  const status = await readMicStatus(udid);
  return { ...micStatusForPreview(status), udid: status.udid, alive: status.alive };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Makes the stdout of a `mic.*` host action safe for a remote viewer. `--quiet` output is one
 * JSON object. Output of another shape is text, and its paths are reduced.
 */
export function sanitizeMicActionStdout(action: string, stdout: string): string {
  if (!stdout) return stdout;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return redactAbsolutePaths(stdout);
  }
  if (!isRecord(parsed)) return redactAbsolutePaths(stdout);
  const safe =
    action === "mic.status"
      ? micStatusForPreview(parsed)
      : pickForPreview(parsed, [...STATE_FIELDS, ...ACTION_FIELDS], ACTION_TEXT_FIELDS);
  return `${JSON.stringify(safe)}${stdout.endsWith("\n") ? "\n" : ""}`;
}

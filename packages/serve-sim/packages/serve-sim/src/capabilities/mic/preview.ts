import { basename, sep } from "path";
import { redactAbsolutePaths, redactHostProcessIds } from "../../host-actions-utils";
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
// The fields of `hookHealth`. `lastHookPid` is not here: it is the process of an app on the host.
const HOOK_HEALTH_FIELDS = [
  "flags",
  "initialized",
  "hooksBound",
  "fakePropRead",
  "ioProcWrapped",
  "inputStarted",
  "missingSymbol",
  "strategy",
  "appCount",
  "fakePropReadCount",
  "ioProcWrapCount",
] as const;
// Free text that can contain a path of the host.
const STATUS_TEXT_FIELDS = ["error", "playbackError"] as const;

// What the `--quiet` output of `mic enable`, `switch`, `play` and `disable` adds. The token of a
// stream selection (`streamSelection`) is not here: see micActionStreamSelection.
const ACTION_FIELDS = ["enabled", "stopped", "present", "helperRelaunched"];
const ACTION_TEXT_FIELDS = [...STATUS_TEXT_FIELDS, "initialError"];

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
  if (isRecord(reply.hookHealth)) {
    const health = reply.hookHealth;
    const safeHealth: Record<string, unknown> = {};
    for (const field of HOOK_HEALTH_FIELDS) {
      if (health[field] !== undefined) safeHealth[field] = health[field];
    }
    safe.hookHealth = safeHealth;
  }
  // `mic enable --quiet` prints `arg: null` for a source that has no file.
  if (typeof reply.arg === "string") safe.arg = sanitizeMicArgForPreview(reply.arg);
  else if (reply.arg === null) safe.arg = null;
  for (const field of textFields) {
    const text = reply[field];
    if (typeof text === "string") safe[field] = redactForViewer(text, knownPaths);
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

/** Text for a remote viewer: no directory and no process ID of the host. */
function redactForViewer(text: string, knownPaths: readonly string[] = []): string {
  return redactHostProcessIds(redactAbsolutePaths(text, knownPaths));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Makes the stdout of a `mic.*` host action safe for a remote viewer. `--quiet` output is one
 * JSON object. Output of another shape is text, and its paths are reduced.
 */
function sanitizeMicActionStdout(
  action: string,
  stdout: string,
  knownPaths: readonly string[],
  requestedUdid: string | undefined,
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
    action === "mic.status"
      ? micStatusForPreview(parsed)
      : pickForPreview(parsed, [...STATE_FIELDS, ...ACTION_FIELDS], ACTION_TEXT_FIELDS, knownPaths);
  // The CLI prints the UDID in upper case. The status route keeps the client's spelling, so a
  // reply for the same device does too. A device name stays the UDID that the CLI found.
  if (
    requestedUdid !== undefined &&
    typeof safe.udid === "string" &&
    safe.udid.toUpperCase() === requestedUdid.toUpperCase()
  ) {
    safe.udid = requestedUdid;
  }
  return `${JSON.stringify(safe)}${stdout.endsWith("\n") ? "\n" : ""}`;
}

/** The device that the request named, as the client wrote it. */
function requestedUdid(params: unknown): string | undefined {
  const udid = isRecord(params) ? params.udid : undefined;
  return typeof udid === "string" && udid !== "" ? udid : undefined;
}

/** The file that the request named, as the client wrote it and as serve-sim passed it on. */
function requestedFilePaths(params: unknown): string[] {
  const target = isRecord(params) ? params.target : undefined;
  if (typeof target !== "string" || !target) return [];
  const parsed = ConfinedPath.safeParse(target);
  return parsed.success ? [target, parsed.data] : [target];
}

// The token of a stream selection contains `helperInstance`, and `<helperInstance>-<count + 1>`
// is the next token. So no reply has it. serve-sim itself needs it for the helper's `audio`
// handshake, and reads it here by the result object of the action that made the selection.
// @ref LLP 0026#ios-cli-host-actions-and-status — rule 7: the token of a stream selection stays in serve-sim
const streamSelections = new WeakMap<object, string>();

function committedStreamSelection(action: string, stdout: string): string | undefined {
  // A status shows the selection of another client, so it is never a source of the token.
  if (action !== "mic.enable" && action !== "mic.switch") return undefined;
  try {
    const parsed: unknown = JSON.parse(stdout);
    const token = isRecord(parsed) ? parsed.streamSelection : undefined;
    return typeof token === "string" && token !== "" ? token : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The token of the stream selection that a `mic.enable` or `mic.switch` action committed.
 * `result` must be the object that `runHostActionAsync` returned for that action. A copy of it,
 * and what a client gets of it, has no token.
 */
export function micActionStreamSelection(result: object): string | undefined {
  return streamSelections.get(result);
}

/**
 * Makes the result of a `mic.*` host action safe for a remote viewer: the listed fields of its
 * stdout, and no path or process ID of the host in its text or in its stderr.
 */
export function micActionResultForPreview<
  T extends { stdout: string; stderr: string; exitCode: number },
>(action: string, params: unknown, result: T): T {
  const knownPaths = requestedFilePaths(params);
  const safe = {
    ...result,
    stdout: sanitizeMicActionStdout(action, result.stdout, knownPaths, requestedUdid(params)),
    stderr: redactForViewer(result.stderr, knownPaths),
  };
  const selection =
    result.exitCode === 0 ? committedStreamSelection(action, result.stdout) : undefined;
  if (selection !== undefined) streamSelections.set(safe, selection);
  return safe;
}

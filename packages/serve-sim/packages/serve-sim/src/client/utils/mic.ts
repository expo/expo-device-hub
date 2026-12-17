// The host microphone is never a source: the feed is silence, a file, or this browser's microphone.
export type MicSource = "silence" | "file" | "browser";

export type MicPlaybackState = "idle" | "armed" | "playing" | "ended";

export type MicPillState = "ready" | "armed" | "active" | "disconnected" | "error";

export const MIC_POLL_INTERVAL_MS = 3000;

// The longest time that the page waits for the reply to one `mic.*` host action.
//
// The server stops the command of a host action after 120 s (`DEFAULT_ACTION_TIMEOUT_MS` in
// `src/host-actions-utils.ts`), and then replies. `serve-sim mic enable` alone can wait 90 s for
// the launch-state lock and 30 s for each `simctl` step after it, so a slow host does reach that
// limit. The server runs the mic actions of a device one at a time for all pages, so an action
// can also wait for one action of another page: 120 s more. The last 30 s are for the stop of the
// command, the reply and the network. A shorter limit would end an action that is slow and not
// lost. A host that raises `SERVE_SIM_ACTION_TIMEOUT_MS` above 120 s can make an action slower
// than this limit.
// @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 12: a command with no reply ends the socket
export const MIC_COMMAND_TIMEOUT_MS = 2 * 120_000 + 30_000;
export const MIC_COMMAND_TIMED_OUT =
  "The preview did not answer the microphone command, so this page opened a new connection to it. Check the source, then try again.";

export interface MicStatusResponse {
  alive?: boolean;
  /** False on silence, on an armed/ended file, and on a stream with no audio arriving. */
  connected?: boolean;
  source?: string;
  playbackState?: MicPlaybackState;
  arg?: string;
  loop?: boolean;
  /** The hook counters that apps report. The panel reads only the error derived from them. */
  hookHealth?: unknown;
  /** Set when apps loaded the injector but its CoreAudio hooks did not bind. */
  hookHealthError?: string;
  /** Set when the helper is running but did not answer. */
  error?: string;
}

type MicStatusRequest = (
  endpoint: string,
  init: RequestInit,
) => Promise<Pick<Response, "ok" | "json">>;

export async function requestMicStatus(
  endpoint: string,
  request: MicStatusRequest = fetch,
): Promise<MicStatusResponse | null> {
  try {
    const response = await request(endpoint, { cache: "no-store" });
    if (!response.ok) return null;
    const value = (await response.json()) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    if (!("alive" in value) || typeof value.alive !== "boolean") return null;
    return value as MicStatusResponse;
  } catch {
    return null;
  }
}

/**
 * A read lands when the helper is gone or reports a recognized source. The status route answers a
 * live helper whose own status read failed, such as a timeout, with HTTP 200, an error and no source.
 */
export function micStatusLanded(reply: MicStatusResponse | null): boolean {
  return reply !== null && (reply.alive === false || micStatusSourceKey(reply) !== null);
}

/** True while a file or a stream is producing audio. */
export function micStatusConnected(reply: MicStatusResponse | null): boolean {
  return (
    reply?.alive === true &&
    (reply.source === "file" || reply.source === "stream") &&
    reply.connected === true
  );
}

/**
 * True while the helper has a source that Disable would stop. Silence is the idle state of a
 * session, and a file that reached its end replays on Play or re-arms on Enable, so neither counts.
 */
export function micStatusEnabled(reply: MicStatusResponse | null): boolean {
  if (reply?.alive !== true) return false;
  if (reply.source === "stream") return true;
  if (reply.source !== "file") return false;
  if (reply.playbackState === "armed" || reply.playbackState === "playing") return true;
  if (reply.playbackState === "ended" || reply.playbackState === "idle") return false;
  return reply.connected === true;
}

/**
 * A session starts the helper on silence, so a live helper with no audio is Ready. A file waiting
 * for an app to record is Armed; once playing it becomes Active. Only a stream with no tab sending
 * audio, or a helper that died while armed/active, is Disconnected.
 */
export function nextMicPillState(current: MicPillState, reply: MicStatusResponse): MicPillState {
  if (typeof reply.hookHealthError === "string" && reply.hookHealthError) return "error";
  if (reply.alive !== true)
    return current === "active" || current === "armed" ? "disconnected" : "ready";
  // The helper is running but did not answer: one missed reply changes nothing.
  if (typeof reply.source !== "string") return current;
  if (micStatusConnected(reply)) return "active";
  if (reply.source === "file" && reply.playbackState === "armed") return "armed";
  return reply.source === "stream" ? "disconnected" : "ready";
}

export function micSourceKey(source: MicSource, filePath: string, loop: boolean): string {
  return source === "file" ? `file::${filePath}::${loop ? "loop" : "once"}` : `${source}::::`;
}

/** True for a key that `micSourceKey` made for a file. */
export function isMicFileSourceKey(key: string | null): boolean {
  return key !== null && key.startsWith("file::");
}

export function micStatusSourceKey(reply: {
  source?: string;
  arg?: string;
  loop?: boolean;
}): string | null {
  if (reply.source === "silence" || reply.source === "none")
    return micSourceKey("silence", "", false);
  if (reply.source === "stream") return micSourceKey("browser", "", false);
  if (reply.source === "file") return micSourceKey("file", reply.arg ?? "", reply.loop === true);
  return null;
}

type MicActionParams =
  | { source: "silence" }
  | { source: "stream" }
  | { source: "file"; target: string; loop: boolean };

/** The host actions reject a path or a loop value on any source but a file. */
export function micActionParams(
  source: MicSource,
  filePath: string,
  loop: boolean,
): MicActionParams {
  if (source === "file") return { source: "file", target: filePath.trim(), loop };
  return { source: source === "browser" ? "stream" : "silence" };
}

// CoreAudio AVAudioFile containers; WebM/Matroska and Ogg are excluded because CoreAudio cannot decode them.
const AUDIO_EXTENSIONS = new Set([
  "wav",
  "mp3",
  "m4a",
  "aac",
  "caf",
  "aiff",
  "aif",
  "flac",
  "opus",
  "mp4",
]);

const UNSUPPORTED_AUDIO_TYPES = new Set([
  "audio/webm",
  "audio/x-matroska",
  "audio/matroska",
  "audio/ogg",
]);

function extensionOf(name: string | undefined): string {
  const lower = (name ?? "").toLowerCase();
  const dot = lower.lastIndexOf(".");
  return dot < 0 ? "" : lower.slice(dot + 1);
}

export function isAudioFile(file: { type?: string; name?: string }): boolean {
  const type = (file.type ?? "").toLowerCase().split(";", 1)[0]!.trim();
  if (UNSUPPORTED_AUDIO_TYPES.has(type)) return false;
  if (type.startsWith("audio/")) return true;
  return AUDIO_EXTENSIONS.has(extensionOf(file.name));
}

/** The extension to stage an upload under. The helper opens the file by its content. */
export function audioFileExtension(file: { type?: string; name?: string }): string {
  const extension = extensionOf(file.name);
  return /^[a-z0-9]{1,8}$/.test(extension) ? extension : "wav";
}

export const MIC_LARGE_AUDIO_BYTES = 100 * 1024 * 1024;
export const MIC_LARGE_AUDIO_WARNING = "Large audio file (>100 MB) — the upload may take a while";

export function isOversizedMicAudio(file: { size: number }): boolean {
  return file.size > MIC_LARGE_AUDIO_BYTES;
}

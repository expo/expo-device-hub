import type { ScreenshotMetadata } from "./screenshot-metadata";
import { execFile } from "child_process";
import { chmod, lstat, mkdir, readdir, rm } from "fs/promises";
import { homedir, tmpdir } from "os";
import { basename, dirname, join } from "path";
import { UPLOAD_ROOT } from "./host-paths";
import { stateDir } from "./state-paths";

export interface HostActionResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  /** Set when the deadline killed the child; the remedy differs from an ordinary non-zero exit. */
  timedOut?: true;
  /** Present on successful screenshot path results. */
  metadata?: ScreenshotMetadata;
}

export interface Invocation {
  file: string;
  args: string[];
  timeoutMs?: number;
}

export function serveSimInvocation(binPath: string, args: string[]): Invocation {
  if (binPath.endsWith(".ts")) return { file: "bun", args: [binPath, ...args] };
  if (binPath.endsWith(".js")) return { file: "node", args: [binPath, ...args] };
  return { file: binPath, args };
}

/**
 * `simctl` wedges on a busy or unwarmed simulator and never returns. Without a deadline a stuck
 * child holds its slot for the life of the process, so eight of them silence the channel for good.
 * Read per call so a slow host can raise it without a rebuild.
 */
const DEFAULT_ACTION_TIMEOUT_MS = 120_000;

export function actionTimeoutMs(): number {
  const configured = Number(process.env.SERVE_SIM_ACTION_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_ACTION_TIMEOUT_MS;
}

/** A safe client message for a native operation that cannot be reaped as a child process. */
export class HostActionTimeoutError extends Error {
  constructor(operation: string, timeoutMs: number) {
    super(
      `${operation} did not finish within ${timeoutMs / 1000}s. The simulator or host may be busy; try again.`,
    );
  }
}

export async function withHostActionDeadline<T>(
  work: Promise<T>,
  operation: string,
  timeoutMs = actionTimeoutMs(),
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new HostActionTimeoutError(operation, timeoutMs)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function createSerialQueue(): <T>(work: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return (work) => {
    const result = tail.then(work, work);
    tail = result.catch(() => {});
    return result;
  };
}

/** mkdir's mode only applies on creation, so a directory from an earlier run keeps its mode. */
export async function ensurePrivateDirAsync(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => {});
}

/** Drops entries older than maxAgeMs, then reports the bytes the rest still hold. */
export async function pruneStaleEntriesAsync(
  dir: string,
  maxAgeMs: number,
  include: (entry: string) => boolean = () => true,
): Promise<number> {
  let total = 0;
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return 0;
  }
  const cutoff = Date.now() - maxAgeMs;
  for (const entry of entries) {
    if (!include(entry)) continue;
    const full = join(dir, entry);
    try {
      const info = await lstat(full);
      if (info.mtimeMs < cutoff) await rm(full, { force: true, recursive: true });
      else total += info.size;
    } catch {}
  }
  return total;
}

/** Child output is useful, but a stack trace prints the operator's checkout. Keep the message. */
export function redactHostPaths(text: string): string {
  if (!text) return text;
  return text
    .split(homedir())
    .join("~")
    .replace(/\/(?:private\/)?var\/folders\/\S+/g, "<tmp>");
}

// Two characters of the private use area: no path and no message of the host has them. A known
// path becomes `MARK_OPEN <index> MARK_CLOSE` while a text is reduced.
const MARK_OPEN = String.fromCharCode(0xe000);
const MARK_CLOSE = String.fromCharCode(0xe001);
const MARK = new RegExp(`${MARK_OPEN}(\\d+)${MARK_CLOSE}`, "g");
// What stands for a whole path that is already reduced. No directory can be before it.
const REDUCED_PATH = new RegExp(`${MARK_OPEN}\\d+${MARK_CLOSE}|<tmp>|~`, "g");
// A character that can be part of a file name in a relative path, such as `takes/clip.wav`.
const NAME = "\\p{L}\\p{N}\\p{M}_";

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Where an absolute path starts in a line. A `/` after a name character is a part of a relative
// path, and `//` is a part of a URL. `~` alone is a start too: `redactHostPaths` makes it from the
// home directory, also when a longer name follows (`~ (old)/…`).
const PATH_START = new RegExp(
  [
    `${MARK_OPEN}\\d+${MARK_CLOSE}`,
    "<tmp>",
    `(?<![${NAME}])file:(?=/)`,
    `(?<![${NAME}./~])~`,
    `(?<![${NAME}.~/])/(?=[^\\s/])`,
  ].join("|"),
  "iu",
);

/** The directories under which the user's temporary files are, as the caller and the system spell them. */
function tempRoots(): string[] {
  return [...new Set([tmpdir(), dirname(UPLOAD_ROOT)])].filter((root) => root.length > 1);
}

// As redactHostPaths: a temporary path is `<tmp>`, up to the next space.
function redactTempPaths(text: string): string {
  const roots = tempRoots().map((root) => `${escapeRegExp(root)}(?![${NAME}.-])\\S*`);
  return text.replace(
    new RegExp(["(?:/private)?/var/folders/\\S+", ...roots].join("|"), "giu"),
    "<tmp>",
  );
}

interface KnownPath {
  /** How the path can be written in a text: as it is, and as in a `file:` URL. */
  forms: string[];
  /** What stays of the path when nothing of a longer path follows it. */
  shown: string;
}

// Paths that serve-sim knows before it reads the text. A regular expression cannot find where
// such a path starts in every text (`x/Users/name`, `--log=/Users/name`), and the user's name is in
// the home directory, so these are found as exact strings.
function knownPaths(extra: readonly string[]): KnownPath[] {
  const home = homedir();
  const paths = [
    home,
    stateDir(),
    ...(process.env.SERVE_SIM_ADDITIONAL_DYLIBS ?? "").split(":"),
    ...extra,
  ].map((path) => path.replace(/\/+$/, ""));
  return [...new Set(paths)]
    .filter((path) => path.startsWith("/") && path.length > 1)
    .sort((a, b) => b.length - a.length)
    .map((path) => ({
      forms: [...new Set([path, fileUrlPath(path)])],
      shown: path === home ? "~" : basename(path),
    }));
}

function fileUrlPath(path: string): string {
  try {
    return encodeURI(path);
  } catch {
    // A name with half of a surrogate pair has no URL form.
    return path;
  }
}

// A process ID of the host in the text of an error: `pid 123`, `pid: 123`, `kill 123`,
// `kill -9 123` and `ps -p 123`.
const HOST_PID = /\b(pid:?\s+|kill\s+(?:-\w+\s+)?|ps\s+-p\s+)\d+\b/giu;

/**
 * For text that a remote viewer reads: no process ID of the host stays in it. The words around
 * it stay, so the message still says what to do on the host.
 */
// @ref LLP 0026#ios-cli-host-actions-and-status — rule 2: a viewer needs no process ID of the host
export function redactHostProcessIds(text: string): string {
  if (!text) return text;
  return text.replace(HOST_PID, "$1<pid>");
}

/**
 * For text that a remote viewer reads: no directory of an absolute path stays in it.
 *
 * A path can have a space, a quote, a bracket or a comma in it, so no character says where a path
 * ends, and a rule that stops at one of them shows every directory after it. So each line loses
 * the text from the start of its first absolute path to its last `/`. What stays is the last
 * part of the last path: a file name. A line with two paths, or with a `/` after its path, loses
 * the text between them too. That is the price of a rule that cannot show a directory.
 *
 * A path starts at a `/` that no name character precedes, at `~`, at `file:`, at `<tmp>`, and at
 * each known path: the home directory, the state directory, the files of
 * `SERVE_SIM_ADDITIONAL_DYLIBS`, and `known` (for example the file that the request named).
 */
// @ref LLP 0026#ios-cli-host-actions-and-status — rule 2: a text loses everything from the start of a path to the last `/` of its line
export function redactAbsolutePaths(text: string, known: readonly string[] = []): string {
  if (!text) return text;
  const paths = knownPaths(known);
  let marked = redactTempPaths(text.replaceAll(MARK_OPEN, "?").replaceAll(MARK_CLOSE, "?"));
  paths.forEach(({ forms }, index) => {
    for (const form of forms) {
      marked = marked.replace(
        new RegExp(escapeRegExp(form), "giu"),
        `${MARK_OPEN}${index}${MARK_CLOSE}`,
      );
    }
  });
  return marked
    .replace(/[^\r\n]+/g, (line) => {
      const start = PATH_START.exec(line);
      if (!start) return line;
      // `/name` with no later `/` names no directory.
      const lastSlash = line.lastIndexOf("/");
      let end = lastSlash > start.index ? lastSlash + 1 : start.index;
      // A reduced path has no `/` in it, and the directories of a longer path can be before it:
      // `/Volumes/Data` and the home directory give `/Volumes/Data~`.
      for (const reduced of line.matchAll(REDUCED_PATH)) end = Math.max(end, reduced.index);
      return line.slice(0, start.index) + line.slice(end);
    })
    .replace(MARK, (_, index: string) => paths[Number(index)]?.shown ?? "");
}

export function installAppInvocation(udid: string, path: string): Invocation {
  return { file: "xcrun", args: ["simctl", "install", udid, path] };
}

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export function runInvocation({ file, args, timeoutMs }: Invocation): Promise<HostActionResult> {
  const deadlineMs = timeoutMs ?? actionTimeoutMs();
  return new Promise<HostActionResult>((resolve) => {
    execFile(
      file,
      args,
      { maxBuffer: MAX_OUTPUT_BYTES, timeout: deadlineMs, killSignal: "SIGKILL" },
      (err, stdout, stderr) => {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          resolve({
            stdout: "",
            stderr:
              `The ${basename(file)} command printed more than ${MAX_OUTPUT_BYTES / 1024 ** 2} MiB to stdout or stderr. ` +
              "Ask for less output, or use a smaller file, and try again.",
            exitCode: 1,
          });
          return;
        }
        // `killed` distinguishes the deadline's own kill from a SIGKILL the operator or the OOM
        // killer sent, which must not be reported as "the command did not finish in time".
        const spawned = err as
          | (NodeJS.ErrnoException & { signal?: string; killed?: boolean })
          | null;
        if (spawned?.killed === true && spawned.signal === "SIGKILL") {
          resolve({
            stdout: stdout.toString(),
            stderr:
              `The ${basename(file)} command did not finish within ${deadlineMs / 1000}s and was ` +
              "stopped. The simulator or the host may be busy; try again, and restart the " +
              "simulator if this repeats.",
            exitCode: 1,
            timedOut: true,
          });
          return;
        }
        resolve({
          stdout: stdout.toString(),
          // Never `err.message`: it embeds the absolute binary path and the full argv.
          stderr:
            redactHostPaths(stderr.toString()) ||
            (typeof code === "string" ? `spawn failed (${code})` : ""),
          exitCode: err ? (typeof code === "number" ? code : 1) : 0,
        });
      },
    );
  });
}

export function ok(stdout = ""): HostActionResult {
  return { stdout, stderr: "", exitCode: 0 };
}

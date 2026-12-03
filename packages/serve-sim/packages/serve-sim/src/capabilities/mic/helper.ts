import { execFileSync } from "child_process";
import { createHash } from "crypto";
import { existsSync, readFileSync, unlinkSync } from "fs";
import { basename, join } from "path";
import { hasProcessExited, isProcessAlive, sleepSync } from "../../process-utils";
import { stateDir } from "../../state-paths";

export function micStateDir(): string {
  return join(stateDir(), "simmic");
}

// The helper answers a `switch` or `play` within its own deadline of 2000 ms, also when the
// request fails. This wait must be longer: with a shorter one, serve-sim reports a failure for a
// switch that the helper then commits. Keep it at 2500 ms or more.
// @ref LLP 0026#ios-helper-and-control-protocol — rule 3: one deadline for a switch
const HELPER_TIMEOUT_MS = 3000;

// A helper that starts after a killed one removes the abandoned socket file a moment before it
// binds its own, so a live helper can have no socket file for an instant.
const SOCKET_GAP_RETRY_MS = 25;
const SOCKET_GAP_RETRIES = 4;

export interface MicHookHealth {
  flags: number;
  initialized: boolean;
  hooksBound: boolean;
  fakePropRead: boolean;
  ioProcWrapped: boolean;
  inputStarted: boolean;
  missingSymbol: boolean;
  strategy: string;
  appCount: number;
  fakePropReadCount: number;
  ioProcWrapCount: number;
  lastHookPid: number;
}

export type MicPlaybackState = "idle" | "armed" | "playing" | "ended";

export interface MicHelperReply {
  [key: string]: unknown;
  ok?: boolean;
  connected?: boolean;
  source?: string;
  playbackState?: MicPlaybackState;
  arg?: string;
  loop?: boolean;
  writeFrame?: number;
  hookHealth?: MicHookHealth;
  error?: string;
  /** The shm ring header version. */
  protocol?: number;
  /** The control protocol and source set; absent from helpers of earlier releases. */
  helperRevision?: number;
  /** Set when the helper's first source failed at startup and fell back to silence. */
  initialError?: string;
  /**
   * Token of the active stream selection, `<helperInstance>-<count>`. Only a reply with
   * `ok: true` has it, and only while `source === "stream"`. Compare it exactly.
   */
  streamSelection?: string;
  /** 16 hex digits, random for each helper process. */
  helperInstance?: string;
  /** Why the active file stopped before its end. Names the file, never its directory. */
  playbackError?: string;
  /** The process ID of the helper that sent the reply. */
  pid?: number;
}

export interface MicStatusReply extends MicHelperReply {
  udid: string;
  alive: boolean;
  helperPid?: number | null;
  /** Set when apps loaded the injector but its CoreAudio hooks did not bind. Not a helper error. */
  hookHealthError?: string;
}

/**
 * Explains a hook failure that apps reported through the ring. Returns nothing while the hooks
 * are healthy and before any app has loaded the injector.
 */
export function micHookHealthError(hookHealth: MicHookHealth | undefined): string | undefined {
  if (hookHealth?.missingSymbol === true) {
    return "Microphone HAL hooks could not bind all CoreAudio symbols on this simulator runtime.";
  }
  if (hookHealth?.initialized === true && hookHealth.hooksBound === false) {
    return "Microphone HAL hooks initialized without binding CoreAudio symbols on this simulator runtime.";
  }
  return undefined;
}

export function micShmNameForUdid(udid: string): string {
  // POSIX shm names on macOS have a 31-char limit. Hash the UDID short.
  const normalized = udid.toUpperCase();
  const short = createHash("sha1").update(normalized).digest("hex").slice(0, 8);
  return `/serve-sim-mic-${short}`;
}

// The ring name and the socket path hash the uppercase UDID, so the PID file uses it too: every
// spelling of one UDID gives the same three names.
export function micHelperPidFile(udid: string): string {
  return join(micStateDir(), `${udid.toUpperCase()}.pid`);
}

export function micHelperSocketFile(udid: string): string {
  // POSIX sun_path is 104 chars on macOS, so keep this short.
  const short = createHash("sha1").update(udid.toUpperCase()).digest("hex").slice(0, 12);
  return `/tmp/serve-sim-mic-${short}.sock`;
}

export function readMicHelperPid(udid: string): number | null {
  try {
    const pid = Number(readFileSync(micHelperPidFile(udid), "utf-8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function parseMicHelperReply(value: unknown): MicHelperReply {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid mic helper reply");
  }
  return value as MicHelperReply;
}

export async function sendMicHelperCommand(udid: string, command: object): Promise<MicHelperReply> {
  const socketPath = micHelperSocketFile(udid);
  if (!existsSync(socketPath)) {
    throw Object.assign(new Error("mic helper socket not found"), { code: "ENOENT" });
  }
  const net = await import("net");
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    socket.setEncoding("utf8");
    let buffer = "";
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;

    const settle = (error?: unknown, reply?: MicHelperReply) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      if (error) reject(error);
      else resolve(reply ?? {});
    };

    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      try {
        settle(undefined, parseMicHelperReply(JSON.parse(buffer.slice(0, newline)) as unknown));
      } catch (error) {
        settle(error);
      }
      socket.end();
    });
    socket.on("error", settle);
    socket.on("close", () =>
      settle(Object.assign(new Error("socket closed"), { code: MIC_HELPER_CLOSED_CODE })),
    );
    timeout = setTimeout(() => {
      socket.destroy();
      settle(new Error("helper timeout"));
    }, HELPER_TIMEOUT_MS);
    socket.write(JSON.stringify(command) + "\n");
  });
}

/**
 * True when no helper serves the control socket at this moment: the path does not exist, nothing
 * listens on it, or it is not a socket. A helper that is starting gives these errors before it
 * binds and listens. Node reports the three cases with three codes. Bun reports `ENOENT` for all.
 */
export function isMicHelperSocketDownError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ECONNREFUSED" || code === "ENOENT" || code === "ENOTSOCK";
}

// Not a system error code: Bun and Node give no error for this case, only a `close` event.
const MIC_HELPER_CLOSED_CODE = "ERR_MIC_HELPER_CLOSED";

/**
 * True when the connection to the control socket closed before a reply arrived. A helper that
 * exits does this to every request that it has not answered. A helper that lives does it too,
 * for example when it has too many clients. So this error alone does not mean that the helper
 * is gone: check its process before another helper starts.
 */
// @ref LLP 0026#ios-host-side-helper-lifecycle — rule 3: a closed connection alone is not a gone helper
export function isMicHelperConnectionClosedError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === MIC_HELPER_CLOSED_CODE;
}

// The helper's reply to a request that arrives after it began to stop (`SIMMIC_ERR_SHUTTING_DOWN`
// in Sources/SimMicHelper/main.m). It sends this in place of a closed connection when the request
// is read before its control thread ends.
const MIC_HELPER_SHUTTING_DOWN = "helper is shutting down";
const MIC_HELPER_SHUTTING_DOWN_CODE = "ERR_MIC_HELPER_SHUTTING_DOWN";

/** The error for a refused reply. A helper that is stopping gets a code that callers can test. */
export function micHelperReplyError(reply: MicHelperReply, fallback: string): Error {
  const error = new Error(reply.error || fallback);
  return reply.error === MIC_HELPER_SHUTTING_DOWN
    ? Object.assign(error, { code: MIC_HELPER_SHUTTING_DOWN_CODE })
    : error;
}

/**
 * True when the helper refused a request because it is stopping. Like a closed connection, this
 * does not prove that the process is gone yet: wait for it before another helper starts.
 */
export function isMicHelperShuttingDownError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === MIC_HELPER_SHUTTING_DOWN_CODE;
}

function liveMicHelperPid(udid: string): number | null {
  const pid = readMicHelperPid(udid);
  return pid !== null && isProcessAlive(pid) ? pid : null;
}

export function isMicHelperAlive(udid: string, pause: (ms: number) => void = sleepSync): boolean {
  // A helper that this process started and that was killed stays a zombie until it is reaped, and
  // `kill(pid, 0)` still finds it. Its socket file stays too. So look at the process state here;
  // the polled status route keeps the cheaper check.
  const pid = readMicHelperPid(udid);
  if (pid === null || hasProcessExited(pid)) return false;
  const socketPath = micHelperSocketFile(udid);
  for (let attempt = 0; ; attempt++) {
    if (existsSync(socketPath)) return true;
    if (attempt === SOCKET_GAP_RETRIES) return false;
    pause(SOCKET_GAP_RETRY_MS);
  }
}

export async function readMicStatus(udid: string): Promise<MicStatusReply> {
  const helperPid = liveMicHelperPid(udid);
  if (helperPid === null) return { udid, alive: false };
  // The same wait as isMicHelperAlive, without blocking a server that polls this.
  const socketPath = micHelperSocketFile(udid);
  for (let attempt = 0; !existsSync(socketPath); attempt++) {
    if (attempt === SOCKET_GAP_RETRIES) return { udid, alive: false };
    await new Promise((resolve) => setTimeout(resolve, SOCKET_GAP_RETRY_MS));
  }
  try {
    // hookHealthError derives from hookHealth only, so the helper's reply cannot set it.
    const { hookHealthError: _reported, ...reply } = await sendMicHelperCommand(udid, {
      action: "status",
    });
    const hookHealthError = micHookHealthError(reply.hookHealth);
    return {
      ...reply,
      udid,
      alive: true,
      helperPid,
      ...(hookHealthError ? { hookHealthError } : {}),
    };
  } catch (error) {
    return {
      udid,
      alive: true,
      helperPid,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function waitForExit(pid: number, budgetMs: number): boolean {
  const start = Date.now();
  // Each check forks ps.
  while (!hasProcessExited(pid) && Date.now() - start < budgetMs) sleepSync(100);
  return hasProcessExited(pid);
}

const MIC_HELPER_BINARY = "serve-sim-mic-helper";

/** What `ps` reports for a process. */
export interface MicProcessCommand {
  /** The program (`ps -o comm=`), with its directory when it was started with one. */
  comm: string;
  /** The program and its arguments (`ps -o args=`). */
  args: string;
}

/** Returns the program and the command line of `pid`. Throws when the lookup fails. */
export type MicProcessCommandReader = (pid: number) => MicProcessCommand;

function readMicProcessCommand(pid: number): MicProcessCommand {
  // Two calls: the program can have spaces, so one line with both columns cannot be split.
  const column = (name: string) =>
    execFileSync("ps", ["-ww", "-o", `${name}=`, "-p", String(pid)], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    }).trim();
  return { comm: column("comm"), args: column("args") };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * True when `command` is the mic helper of this device: the helper binary, started with this
 * device's ring name or socket path. The binary name alone is not enough, because the helper of
 * another Simulator has the same name. The arguments alone are not enough either: a shell whose
 * arguments quote the helper's command line is not the helper.
 */
function isDeviceMicHelperCommand({ comm, args }: MicProcessCommand, udid: string): boolean {
  if (basename(comm) !== MIC_HELPER_BINARY) return false;
  if (!new RegExp(`(^|/)${escapeRegExp(MIC_HELPER_BINARY)}(\\s|$)`).test(args)) return false;
  const started = (flag: string, value: string) =>
    new RegExp(`\\s${flag}\\s+${escapeRegExp(value)}(\\s|$)`).test(args);
  return (
    started("--shm", micShmNameForUdid(udid)) || started("--socket", micHelperSocketFile(udid))
  );
}

/**
 * True when `pid` runs the mic helper of this device. After a crash or a reboot, the pid file can
 * name a process that reused the PID: an unrelated program, or the mic helper of another
 * Simulator. Neither must get a signal.
 * Throws when `ps` fails while the process lives: the PID may still be the helper,
 * and dropping its files would hide a helper that still holds the shm.
 */
function isMicHelperProcess(
  pid: number,
  udid: string,
  readCommand: MicProcessCommandReader,
): boolean {
  try {
    return isDeviceMicHelperCommand(readCommand(pid), udid);
  } catch {
    if (!isProcessAlive(pid)) return false;
    throw new Error(
      `Could not check whether pid ${pid} on ${udid} is the mic helper, so it was not ` +
        `stopped. Check it with \`ps -p ${pid}\`, stop it if it is the helper, then retry.`,
    );
  }
}

/** Sends `signal` only while `pid` still runs the mic helper of this device. */
function signalMicHelper(
  pid: number,
  udid: string,
  signal: NodeJS.Signals,
  readCommand: MicProcessCommandReader,
): boolean {
  if (!isMicHelperProcess(pid, udid, readCommand)) return false;
  try {
    process.kill(pid, signal);
  } catch {}
  return true;
}

/**
 * Stops the helper that the pid file names, and removes the pid file. It never removes the socket
 * path: a helper removes its own socket when it stops, and the next helper removes an abandoned
 * one. A socket file that is present can belong to a live helper that another serve-sim started.
 */
// @ref LLP 0026#ios-host-side-helper-lifecycle — rule 2: serve-sim never removes the socket path
export function stopMicHelper(
  udid: string,
  readCommand: MicProcessCommandReader = readMicProcessCommand,
): void {
  const pf = micHelperPidFile(udid);
  if (!existsSync(pf)) return;
  const pid = readMicHelperPid(udid);
  // A PID that another process reused is stale state: remove the file, send no signal.
  if (
    pid !== null &&
    !hasProcessExited(pid) &&
    signalMicHelper(pid, udid, "SIGTERM", readCommand)
  ) {
    // Give it a moment to clean up the shm region.
    if (!waitForExit(pid, 1500) && signalMicHelper(pid, udid, "SIGKILL", readCommand)) {
      // Keep the pid file: dropping it would hide a helper that still holds the shm.
      if (!waitForExit(pid, 1500)) {
        throw new Error(
          `The mic helper (pid ${pid}) on ${udid} did not exit, so apps may still be ` +
            `receiving its audio. Stop it with \`kill -9 ${pid}\`, then retry.`,
        );
      }
    }
  }
  try {
    unlinkSync(pf);
  } catch {}
}

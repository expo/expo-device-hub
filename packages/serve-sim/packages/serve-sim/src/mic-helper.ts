import { execFileSync } from "child_process";
import { createHash } from "crypto";
import { existsSync, readFileSync, unlinkSync } from "fs";
import { basename, join } from "path";
import { hasProcessExited, isProcessAlive, sleepSync } from "./process-utils";
import { stateDir } from "./state";

export function micStateDir(): string {
  return join(stateDir(), "simmic");
}

const HELPER_TIMEOUT_MS = 3000;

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
  /** Monotonic ID for the active stream selection, when source === "stream". */
  streamSelection?: number;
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
  if (!existsSync(socketPath)) throw new Error("mic helper socket not found");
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
    socket.on("close", () => settle(new Error("socket closed")));
    timeout = setTimeout(() => {
      socket.destroy();
      settle(new Error("helper timeout"));
    }, HELPER_TIMEOUT_MS);
    socket.write(JSON.stringify(command) + "\n");
  });
}

export function isMicHelperAlive(udid: string): boolean {
  const pid = readMicHelperPid(udid);
  return pid !== null && isProcessAlive(pid) && existsSync(micHelperSocketFile(udid));
}

export async function readMicStatus(udid: string): Promise<MicStatusReply> {
  if (!isMicHelperAlive(udid)) return { udid, alive: false };

  const helperPid = readMicHelperPid(udid);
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

/** Returns the command `pid` runs. Throws when the lookup fails. */
export type MicProcessNameReader = (pid: number) => string;

function readMicProcessName(pid: number): string {
  return execFileSync("ps", ["-o", "comm=", "-p", String(pid)], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 5_000,
  }).trim();
}

/**
 * True when `pid` runs the mic helper binary. After a crash or a reboot, the
 * pid file can name a process that reused the PID, and it must not get a signal.
 * Throws when `ps` fails while the process lives: the PID may still be the helper,
 * and dropping its files would hide a helper that still holds the shm.
 */
function isMicHelperProcess(pid: number, udid: string, readName: MicProcessNameReader): boolean {
  try {
    return basename(readName(pid)) === MIC_HELPER_BINARY;
  } catch {
    if (!isProcessAlive(pid)) return false;
    throw new Error(
      `Could not check whether pid ${pid} on ${udid} is the mic helper, so it was not ` +
        `stopped. Check it with \`ps -p ${pid}\`, stop it if it is the helper, then retry.`,
    );
  }
}

/** Sends `signal` only while `pid` still runs the helper binary. */
function signalMicHelper(
  pid: number,
  udid: string,
  signal: NodeJS.Signals,
  readName: MicProcessNameReader,
): boolean {
  if (!isMicHelperProcess(pid, udid, readName)) return false;
  try {
    process.kill(pid, signal);
  } catch {}
  return true;
}

export function stopMicHelper(
  udid: string,
  readName: MicProcessNameReader = readMicProcessName,
): void {
  const pf = micHelperPidFile(udid);
  if (!existsSync(pf)) return;
  const pid = readMicHelperPid(udid);
  // A PID that another process reused is stale state: remove the files, send no signal.
  if (pid !== null && !hasProcessExited(pid) && signalMicHelper(pid, udid, "SIGTERM", readName)) {
    // Give it a moment to clean up the shm region.
    if (!waitForExit(pid, 1500) && signalMicHelper(pid, udid, "SIGKILL", readName)) {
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
  // A socket left by a killed helper would make the next start look instantly healthy.
  try {
    unlinkSync(micHelperSocketFile(udid));
  } catch {}
}

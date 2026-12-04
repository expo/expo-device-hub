import { createHash } from "crypto";
import { existsSync, readFileSync, unlinkSync } from "fs";
import { join } from "path";
import { sleepSync } from "./runtime";
import { hasProcessExited, isProcessAlive } from "./process-utils";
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
}

export interface MicStatusReply extends MicHelperReply {
  udid: string;
  alive: boolean;
  helperPid?: number | null;
}

export function micHelperPidFile(udid: string): string {
  return join(micStateDir(), `${udid}.pid`);
}

export function micHelperSocketFile(udid: string): string {
  // POSIX sun_path is 104 chars on macOS, so keep this short.
  const short = createHash("sha1").update(udid).digest("hex").slice(0, 12);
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
    const reply = await sendMicHelperCommand(udid, { action: "status" });
    return { ...reply, udid, alive: true, helperPid };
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

export function stopMicHelper(udid: string): void {
  const pf = micHelperPidFile(udid);
  if (!existsSync(pf)) return;
  const pid = readMicHelperPid(udid);
  if (pid !== null && !hasProcessExited(pid)) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
    // Give it a moment to clean up the shm region.
    if (!waitForExit(pid, 1500)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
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

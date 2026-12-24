import { spawn } from "child_process";
import { actionTimeoutMs } from "./host-actions-utils";

export type AppListFilter = "user" | "system" | "all";

export interface InstalledAppSummary {
  bundleId: string;
  name: string | null;
  displayName: string | null;
  version: string | null;
  shortVersion: string | null;
  applicationType: string | null;
  bundlePath: string | null;
  dataContainer: string | null;
}

interface RawSimctlAppEntry {
  ApplicationType?: unknown;
  Bundle?: unknown;
  CFBundleDisplayName?: unknown;
  CFBundleIdentifier?: unknown;
  CFBundleName?: unknown;
  CFBundleShortVersionString?: unknown;
  CFBundleVersion?: unknown;
  DataContainer?: unknown;
  Path?: unknown;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function fileUrlToPath(value: unknown): string | null {
  const raw = stringOrNull(value);
  if (!raw) return null;
  if (!raw.startsWith("file://")) return raw;
  try {
    return decodeURIComponent(new URL(raw).pathname).replace(/\/+$/, "") || "/";
  } catch {
    return raw;
  }
}

export function parseSimctlListApps(
  parsed: unknown,
  filter: AppListFilter = "user",
): InstalledAppSummary[] {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("simctl listapps returned unexpected plist structure");
  }
  const apps: InstalledAppSummary[] = [];
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const entry = value as RawSimctlAppEntry;
    const applicationType = stringOrNull(entry.ApplicationType);
    const normalizedType = applicationType?.toLowerCase();
    if (filter === "user" && normalizedType !== "user") continue;
    if (filter === "system" && normalizedType !== "system") continue;
    const bundleId = stringOrNull(entry.CFBundleIdentifier) ?? key;
    if (!bundleId) continue;
    const displayName = stringOrNull(entry.CFBundleDisplayName);
    const bundleName = stringOrNull(entry.CFBundleName);
    apps.push({
      bundleId,
      name: displayName ?? bundleName,
      displayName,
      version: stringOrNull(entry.CFBundleVersion),
      shortVersion: stringOrNull(entry.CFBundleShortVersionString),
      applicationType,
      bundlePath: stringOrNull(entry.Path) ?? fileUrlToPath(entry.Bundle),
      dataContainer: fileUrlToPath(entry.DataContainer),
    });
  }
  apps.sort((a, b) => a.bundleId.localeCompare(b.bundleId));
  return apps;
}

const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 1 * 1024 * 1024;

function runCommandWithStdin(
  file: string,
  args: string[],
  stdin: string | undefined,
  timeoutMs: number,
  maxStdoutBytes = MAX_STDOUT_BYTES,
): Promise<{ stdout: string; stderr: string; exitCode: number; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let totalStdout = 0;
    let totalStderr = 0;
    const finish = (result: {
      stdout: string;
      stderr: string;
      exitCode: number;
      signal: NodeJS.Signals | null;
    }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      fail(new Error(`${file} timed out after ${timeoutMs / 1000}s`));
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      totalStdout += chunk.length;
      if (totalStdout > maxStdoutBytes) {
        try {
          child.kill("SIGKILL");
        } catch {}
        fail(new Error(`${file} output exceeded ${maxStdoutBytes} bytes`));
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (totalStderr >= MAX_STDERR_BYTES) return;
      const remaining = MAX_STDERR_BYTES - totalStderr;
      stderrChunks.push(chunk.length <= remaining ? chunk : chunk.subarray(0, remaining));
      totalStderr += Math.min(chunk.length, remaining);
    });
    child.on("error", (err) => {
      fail(err);
    });
    child.on("close", (code, signal) => {
      finish({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode: code ?? 1,
        signal,
      });
    });
    if (stdin !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(stdin, "utf8");
    }
  });
}

function exitDetail(
  prefix: string,
  result: { stderr: string; exitCode: number; signal: NodeJS.Signals | null },
): string {
  const stderr = result.stderr.trim();
  if (stderr) return stderr;
  if (result.signal) return `${prefix} killed by signal ${result.signal}`;
  return `${prefix} failed (exit ${result.exitCode})`;
}

export async function listInstalledApps(
  udid: string,
  filter: AppListFilter = "user",
  timeoutMs = actionTimeoutMs(),
  maxStdoutBytes = MAX_STDOUT_BYTES,
): Promise<InstalledAppSummary[]> {
  const deadline = Date.now() + timeoutMs;
  const listed = await runCommandWithStdin(
    "xcrun",
    ["simctl", "listapps", udid],
    undefined,
    timeoutMs,
    maxStdoutBytes,
  );
  if (listed.exitCode !== 0) {
    throw new Error(exitDetail("xcrun simctl listapps", listed));
  }
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw new Error(`xcrun timed out after ${timeoutMs / 1000}s`);
  }
  const converted = await runCommandWithStdin(
    "plutil",
    ["-convert", "json", "-o", "-", "-"],
    listed.stdout,
    remaining,
    maxStdoutBytes,
  );
  if (converted.exitCode !== 0) {
    throw new Error(exitDetail("plutil", converted));
  }
  return parseSimctlListApps(JSON.parse(converted.stdout), filter);
}

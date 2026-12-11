import { expect } from "bun:test";
import { execFileSync, type StdioOptions } from "child_process";
import { existsSync, readFileSync } from "fs";
import { join } from "path";

const PKG_DIR = join(import.meta.dir, "../..");

export const SERVE_SIM_CLI = join(PKG_DIR, "dist/serve-sim.js");
export const LAUNCH_FIXTURE_APP = join(PKG_DIR, "dist/capability-loader/ServeSimLaunchFixture.app");
export const LAUNCH_FIXTURE_BUNDLE_ID = "dev.expo.serve-sim.launch-fixture";

export interface SimctlExecOptions {
  timeoutMs?: number;
  /** Extra variables; simctl passes each `SIMCTL_CHILD_` one to a launched app without its prefix. */
  env?: Record<string, string>;
  maxBuffer?: number;
  stdio?: StdioOptions;
}

/**
 * Runs `xcrun simctl <args>` synchronously for E2E tests without trimming stdout.
 *
 * Passes `{ ...process.env }` explicitly because Bun's `execFileSync` ignores later `process.env`
 * mutations unless `env` is supplied. Defaults `bootstatus` to 180 s and other subcommands to 60 s.
 */
export function simctl(args: string[], options: SimctlExecOptions = {}): string {
  const timeout = options.timeoutMs ?? (args[0] === "bootstatus" ? 180_000 : 60_000);
  return execFileSync("xcrun", ["simctl", ...args], {
    encoding: "utf-8",
    stdio: options.stdio ?? ["ignore", "pipe", "pipe"],
    timeout,
    maxBuffer: options.maxBuffer ?? 4 * 1024 * 1024,
    env: { ...process.env, ...options.env },
  });
}

export interface ServeSimCliOptions {
  cliPath?: string;
  timeoutMs?: number;
  stdio?: StdioOptions;
}

/** Runs the built `serve-sim` CLI synchronously under `node` with the current `process.env`. */
export function runServeSimCli(args: string[], options: ServeSimCliOptions = {}): string {
  return execFileSync("node", [options.cliPath ?? SERVE_SIM_CLI, ...args], {
    encoding: "utf-8",
    stdio: options.stdio ?? ["ignore", "pipe", "pipe"],
    timeout: options.timeoutMs ?? 60_000,
    env: { ...process.env },
  });
}

export interface FixtureLogReader {
  /** Resolves and caches the app's data container path; returns null if the app is not installed. */
  containerPath(app?: string): string | null;
  /** Returns the absolute path to the log file inside the app's data container. */
  logPath(app?: string): string | null;
  /** Reads non-empty lines from the fixture log; if `kind` is given, keeps only `${kind}\t` lines. */
  lines(app?: string, kind?: string): string[];
  /** Reads the raw log file contents, or `""` if missing. */
  readRaw(app?: string): string;
  /** Drops cached container path(s); call after uninstalling or reinstalling an app. */
  invalidate(app?: string): void;
}

// What `simctl get_app_container` prints for a bundle id the device does not have (ENOENT).
const NOT_INSTALLED_STDERR = "domain=NSPOSIXErrorDomain, code=2";

function isAppNotInstalledError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as {
    code?: string;
    killed?: boolean;
    signal?: string | null;
    status?: number | null;
    stderr?: string | Uint8Array;
  };
  if (err.killed || err.signal || err.code === "ETIMEDOUT") return false;
  if (err.status !== 2) return false;
  const stderr =
    typeof err.stderr === "string"
      ? err.stderr
      : err.stderr instanceof Uint8Array
        ? Buffer.from(err.stderr).toString("utf-8")
        : "";
  return stderr.includes(NOT_INSTALLED_STDERR);
}

/**
 * Reads log files written by `ServeSimLaunchFixture.app` (default `Documents/launches.tsv`).
 *
 * Caches `simctl get_app_container` per bundle ID because `get_app_container` blocks for ~0.5 s
 * and polling loops call `lines()` repeatedly. Missing containers (empty output, `(null)`, or
 * `NSPOSIXErrorDomain` ENOENT) are never cached so polling can start before an app finishes
 * installing; all other `simctl` errors propagate.
 */
export function createFixtureLogReader(
  udid: string,
  options: {
    defaultApp?: string;
    relativePath?: string;
    timeoutMs?: number;
  } = {},
): FixtureLogReader {
  const defaultApp = options.defaultApp ?? LAUNCH_FIXTURE_BUNDLE_ID;
  const relativePath = options.relativePath ?? "Documents/launches.tsv";
  const containers = new Map<string, string>();

  function containerPath(app = defaultApp): string | null {
    const cached = containers.get(app);
    if (cached) return cached;
    try {
      const resolved = simctl(["get_app_container", udid, app, "data"], {
        timeoutMs: options.timeoutMs,
      }).trim();
      if (!resolved || resolved === "(null)") return null;
      containers.set(app, resolved);
      return resolved;
    } catch (error) {
      if (isAppNotInstalledError(error)) return null;
      throw error;
    }
  }

  function logPath(app = defaultApp): string | null {
    const container = containerPath(app);
    return container ? join(container, relativePath) : null;
  }

  function readRaw(app = defaultApp): string {
    const path = logPath(app);
    if (!path || !existsSync(path)) return "";
    try {
      return readFileSync(path, "utf-8");
    } catch {
      return "";
    }
  }

  function lines(app = defaultApp, kind?: string): string[] {
    const raw = readRaw(app);
    if (!raw) return [];
    const all = raw.split("\n").filter(Boolean);
    return kind === undefined ? all : all.filter((line) => line.startsWith(`${kind}\t`));
  }

  function invalidate(app?: string): void {
    if (app === undefined) containers.clear();
    else containers.delete(app);
  }

  return { containerPath, logPath, lines, readRaw, invalidate };
}

/** Returns SpringBoard's current PID on `udid`, asserting it is running. */
export function springboardPid(udid: string): string {
  const entry = simctl(["spawn", udid, "launchctl", "list"], { maxBuffer: 8 * 1024 * 1024 })
    .split("\n")
    .find((line) => line.endsWith("\tcom.apple.SpringBoard"));
  const pid = entry?.split("\t")[0] ?? "";
  expect(pid).toMatch(/^\d+$/);
  return pid;
}

import { expect } from "bun:test";
import { execFileSync, type ChildProcess } from "child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { createServer } from "net";
import { tmpdir } from "os";
import { join } from "path";

import { stateDir, stateFileForDevice } from "../state";

export const UDID = "404F2659-7202-4450-8465-912BD2AB744B";
export const EXIT_0_SHIM = "#!/bin/sh\nexit 0\n";
export const EXIT_1_SHIM = "#!/bin/sh\nexit 1\n";
export const SCREENSHOT_SHIM =
  '#!/bin/sh\nif [ "$1" = simctl ] && [ "$2" = list ]; then printf \'{ "devices": {} }\'; exit 0; fi\nfor output; do :; done\nprintf PNG > "$output"\n';

export interface SimctlListDevice {
  udid: string;
  name?: string;
  state: string;
}

export function simctlListJson(devices: Record<string, SimctlListDevice[]> = {}): string {
  return JSON.stringify({ devices });
}

export function bootedDevicesJson(
  udid = UDID,
  name = "iPhone 16",
  runtime = "com.apple.CoreSimulator.SimRuntime.iOS-18-0",
): string {
  return simctlListJson({ [runtime]: [{ udid, name, state: "Booted" }] });
}

function shSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Builds an `xcrun` shim script that answers `simctl list ...` with JSON device data.
 *
 * When `allowedArgs` is provided, only exact `"$*"` invocations in the allowlist receive the JSON
 * payload (e.g. `["simctl list devices booted -j"]`); otherwise any `simctl list ...` call does.
 * Unmatched calls exit with `otherExit` (default `0`). Pass `otherStderr` to also print a message
 * to stderr on unexpected invocations.
 */
export function simctlListShim(options?: {
  devices?: Record<string, SimctlListDevice[]>;
  allowedArgs?: string[];
  otherExit?: number;
  otherStderr?: string;
}): string {
  const payload = simctlListJson(options?.devices ?? {});
  const otherExit = options?.otherExit ?? 0;
  const lines = ["#!/bin/sh"];
  if (options?.allowedArgs !== undefined) {
    if (options.allowedArgs.length > 0) {
      const pattern = options.allowedArgs.map(shSingleQuote).join("|");
      lines.push(
        'case "$*" in',
        `  ${pattern})`,
        "    cat <<'SERVE_SIM_DEVICES'",
        payload,
        "SERVE_SIM_DEVICES",
        "    exit 0",
        "    ;;",
        "esac",
      );
    }
  } else {
    lines.push(
      'if [ "$1" = simctl ] && [ "$2" = list ]; then',
      "  cat <<'SERVE_SIM_DEVICES'",
      payload,
      "SERVE_SIM_DEVICES",
      "  exit 0",
      "fi",
    );
  }
  if (options?.otherStderr) {
    lines.push(`echo ${options.otherStderr} >&2`);
  }
  lines.push(`exit ${otherExit}`, "");
  return lines.join("\n");
}

export const NO_BOOTED_SIM_SHIM = simctlListShim();
export const BOOTED_SIM_SHIM = simctlListShim({
  devices: {
    "com.apple.CoreSimulator.SimRuntime.iOS-18-0": [
      { udid: UDID, name: "iPhone 16", state: "Booted" },
    ],
  },
});

/** Puts throwaway executables first on PATH; `restore` puts PATH back and removes them. */
export function installShims(shims: Record<string, string | { sourceFile: string }>): {
  dir: string;
  restore(): void;
} {
  const dir = mkdtempSync(join(tmpdir(), "serve-sim-shims-"));
  for (const [name, body] of Object.entries(shims)) {
    const shim = join(dir, name);
    if (typeof body === "string") writeFileSync(shim, body);
    else copyFileSync(body.sourceFile, shim);
    chmodSync(shim, 0o755);
  }
  const originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath ?? ""}`;
  return {
    dir,
    restore() {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function withShimsAsync(
  shims: Record<string, string | { sourceFile: string }>,
  run: () => Promise<void>,
): Promise<void> {
  const installed = installShims(shims);
  try {
    await run();
  } finally {
    installed.restore();
  }
}

/** The action deadline is read per call, so a test can shorten the shipped two minutes. */
export async function withActionTimeoutAsync(ms: number, run: () => Promise<void>): Promise<void> {
  const original = process.env.SERVE_SIM_ACTION_TIMEOUT_MS;
  process.env.SERVE_SIM_ACTION_TIMEOUT_MS = String(ms);
  try {
    await run();
  } finally {
    if (original === undefined) delete process.env.SERVE_SIM_ACTION_TIMEOUT_MS;
    else process.env.SERVE_SIM_ACTION_TIMEOUT_MS = original;
  }
}

/** What a serving process records about itself; ownership is read from this, never from `ps`. */
export function recordState(udid: string, pid: number, port: number): () => void {
  mkdirSync(stateDir(), { recursive: true });
  const file = stateFileForDevice(udid);
  writeFileSync(
    file,
    JSON.stringify({
      pid,
      port,
      device: udid,
      url: `http://127.0.0.1:${port}`,
      streamUrl: `http://127.0.0.1:${port}/stream.mjpeg`,
      wsUrl: `ws://127.0.0.1:${port}/ws`,
    }),
  );
  return () => rmSync(file, { force: true });
}

/**
 * A throwaway state directory, so a record this test leaves behind can never name a live pid.
 *
 * Bun snapshots the environment at startup, so a child only sees the override when the caller
 * passes `{ ...process.env }` as its `env`; without that it reads the live directory.
 */
export function useTempStateDir(): { dir: string; restore(): void } {
  const dir = mkdtempSync(join(tmpdir(), "serve-sim-state-"));
  const original = process.env.SERVE_SIM_STATE_DIR;
  process.env.SERVE_SIM_STATE_DIR = dir;
  return {
    dir,
    restore() {
      if (original === undefined) delete process.env.SERVE_SIM_STATE_DIR;
      else process.env.SERVE_SIM_STATE_DIR = original;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** An OS-assigned port, so a test never names one a neighbouring run may already hold. */
export function freePortAsync(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => reject(new Error("could not allocate a port")));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

/**
 * SIGKILL every serve-sim helper still streaming a device.
 *
 * `--kill <udid>` only reaches the pid in the state file, so a run that detached twice for one
 * device leaves the first helper behind. Several still attached to the same simulator starve the
 * capture subsystem, and the next server binds its port but never finishes initialising.
 *
 * Matched on whole argv tokens, and never against this process's own ancestors: a substring test
 * also selects the shell that launched the test run, because its command line carries the udid.
 */
export function killHelpersForDevice(udid: string): void {
  let listing = "";
  try {
    listing = execFileSync("ps", ["-Ao", "pid=,ppid=,command="], { encoding: "utf-8" });
  } catch {
    return;
  }

  const parents = new Map<number, number>();
  const candidates = new Map<number, string[]>();
  for (const line of listing.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const [, pid, ppid, command] = match;
    parents.set(Number(pid), Number(ppid));
    candidates.set(Number(pid), command!.split(/\s+/));
  }

  const ancestors = new Set<number>();
  for (let pid = process.pid; pid > 1 && !ancestors.has(pid); pid = parents.get(pid) ?? 0) {
    ancestors.add(pid);
  }

  for (const [pid, tokens] of candidates) {
    if (ancestors.has(pid)) continue;
    if (!tokens.includes(udid) || !tokens.includes("--transport")) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

/**
 * Stops a spawned serve-sim with SIGTERM so its shutdown releases the device session, and falls
 * back to SIGKILL after `timeoutMs`. SIGKILL alone skips that release: the session's default
 * startup capabilities (such as the mic injector) stay in the device's DYLD_INSERT_LIBRARIES,
 * and their helpers keep running, for every test that runs after it.
 */
export async function stopServer(child: ChildProcess | null, timeoutMs = 30_000): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((done) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      done();
    }, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      done();
    });
    child.kill("SIGTERM");
  });
}

/** Writes a 24-bit BMP whose pixel at (x, y), top-left origin, is `color(x, y)` as [red, green, blue]. */
export function writeBmp(
  path: string,
  width: number,
  height: number,
  color: (x: number, y: number) => readonly [number, number, number],
): string {
  const rowBytes = Math.ceil((width * 3) / 4) * 4;
  const bmp = Buffer.alloc(54 + rowBytes * height);
  bmp.write("BM");
  bmp.writeUInt32LE(bmp.length, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(width, 18);
  bmp.writeInt32LE(height, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  bmp.writeUInt32LE(rowBytes * height, 34);
  // BMP rows run bottom-up.
  for (let row = 0; row < height; row++) {
    for (let x = 0; x < width; x++) {
      const [red, green, blue] = color(x, height - 1 - row);
      const i = 54 + row * rowBytes + x * 3;
      bmp[i] = blue;
      bmp[i + 1] = green;
      bmp[i + 2] = red;
    }
  }
  writeFileSync(path, bmp);
  return path;
}

export interface WaitForOptions {
  timeoutMs?: number;
  intervalMs?: number;
  message?: string | (() => string | Promise<string>);
}

/** Polls `check` until it returns `true` or `timeoutMs` elapses, returning whether it succeeded. */
export async function pollUntil(
  check: () => boolean | Promise<boolean>,
  timeoutMs: number,
  intervalMs = 100,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (await check()) return true;
    if (Date.now() >= deadline) return false;
    await Bun.sleep(intervalMs);
  }
}

/** Polls `check` until it returns `true`, or fails the test via `expect`. */
export async function waitFor(
  check: () => boolean | Promise<boolean>,
  options: WaitForOptions = {},
): Promise<void> {
  const { timeoutMs = 15_000, intervalMs = 100, message } = options;
  if (await pollUntil(check, timeoutMs, intervalMs)) return;
  const detail = typeof message === "function" ? await message() : message;
  if (detail !== undefined) {
    expect(false, detail).toBe(true);
  } else {
    expect(false).toBe(true);
  }
}

/** Polls `read` until it equals `expected`, or fails the test via `expect(value).toBe(expected)`. */
export async function waitForValue<T>(
  read: () => T | Promise<T>,
  expected: Awaited<T>,
  options: WaitForOptions = {},
): Promise<void> {
  const { timeoutMs = 10_000, intervalMs = 100, message } = options;
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (value !== expected && Date.now() < deadline) {
    await Bun.sleep(intervalMs);
    value = await read();
  }
  if (value !== expected) {
    const detail = typeof message === "function" ? await message() : message;
    if (detail !== undefined) {
      expect(value, detail).toBe(expected);
    } else {
      expect(value).toBe(expected);
    }
  }
}

/** Returns whether `pid` is currently alive according to `process.kill(pid, 0)`. */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export interface JsonWebSocketClient<Reply> {
  next: () => Promise<Reply>;
  send: (body: Record<string, unknown>) => void;
  close: () => void;
  closed: Promise<void>;
}

/** Connects a WebSocket that queues parsed JSON messages for sequential `next()` reads. */
export function connectJsonWebSocket<Reply = Record<string, unknown>>(
  url: string,
  protocols?: string | string[],
  timeoutMs = 5000,
): Promise<JsonWebSocketClient<Reply>> {
  return new Promise((resolve, reject) => {
    const ws = protocols === undefined ? new WebSocket(url) : new WebSocket(url, protocols);
    const queue: Reply[] = [];
    const waiters: Array<(reply: Reply) => void> = [];
    let closeResolve: () => void = () => {};
    const closed = new Promise<void>((r) => {
      closeResolve = r;
    });
    const timer = setTimeout(() => reject(new Error("connect timeout")), timeoutMs);
    ws.onopen = () => {
      clearTimeout(timer);
      resolve({
        next: () =>
          new Promise<Reply>((r, rej) => {
            const queued = queue.shift();
            if (queued !== undefined) return r(queued);
            const bail = setTimeout(() => rej(new Error("reply timeout")), timeoutMs);
            waiters.push((reply) => {
              clearTimeout(bail);
              r(reply);
            });
          }),
        send: (body) => ws.send(JSON.stringify(body)),
        close: () => ws.close(),
        closed,
      });
    };
    ws.onmessage = (event) => {
      const reply = JSON.parse(String(event.data)) as Reply;
      const waiter = waiters.shift();
      if (waiter) waiter(reply);
      else queue.push(reply);
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error("socket error"));
    };
    ws.onclose = () => closeResolve();
  });
}

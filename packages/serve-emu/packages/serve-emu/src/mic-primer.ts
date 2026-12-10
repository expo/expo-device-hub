import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { execText } from "./exec.ts";

/**
 * On-device microphone priming helper for Android emulators.
 *
 * The emulator's `injectAudio` gRPC handler attaches its audio forwarder only to a `virtio-snd`
 * input voice that is actively recording when the first packet arrives, and crashes if opened
 * before the guest prepares a capture stream (LLP 0026, Android rule 2). Once attached, the
 * forwarder stays attached for every subsequent recording while the gRPC stream stays open.
 *
 * This module pushes our minimal {@code vendor/mic-primer.dex} helper and starts it under
 * {@code app_process}. The helper opens an {@code AudioRecord}, waits until real frames arrive
 * from the guest capture path, prints {@code READY}, and keeps draining frames until the host
 * signals {@code STOP} after opening {@code injectAudio} and writing initial silence packets.
 */

const here = dirname(fileURLToPath(import.meta.url));
// `src/mic-primer.ts` → `<pkg>/vendor`; `dist/mic-primer.js` → `<pkg>/vendor`.
export const MIC_PRIMER_DEX_PATH = join(here, "..", "vendor", "mic-primer.dex");
export const MIC_PRIMER_MAIN_CLASS = "dev.expo.serveemu.MicPrimer";

/** Timeout for waiting on the helper to print `READY`. */
export const PRIME_READY_TIMEOUT_MS = 5_000;
/** Upper bound passed to the on-device helper so it can never keep recording if the host dies. */
export const PRIME_HELPER_TIMEOUT_MS = 8_000;
/** Timeout for individual `adb` file-staging commands. */
const PRIME_ADB_TIMEOUT_MS = 5_000;
/** How long to wait for the helper to exit cleanly after sending `STOP`. */
const PRIME_EXIT_TIMEOUT_MS = 1_500;

let cachedDex: Promise<{ path: string; remotePath: string }> | null = null;
let tempCounter = 0;

async function resolveDexInfo(dexPath: string): Promise<{ path: string; remotePath: string }> {
  if (dexPath === MIC_PRIMER_DEX_PATH && cachedDex) return cachedDex;
  const compute = async () => {
    const bytes = await readFile(dexPath);
    const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 12);
    return {
      path: dexPath,
      remotePath: `/data/local/tmp/serve-emu-mic-primer-${hash}.dex`,
    };
  };
  if (dexPath !== MIC_PRIMER_DEX_PATH) return compute();
  const pending = compute();
  cachedDex = pending;
  try {
    return await pending;
  } catch (error) {
    if (cachedDex === pending) cachedDex = null;
    throw error;
  }
}

export interface MicPrimerChild {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  once(event: "error", listener: (error: Error) => void): this;
  kill(signal?: NodeJS.Signals): boolean;
}

export type MicPrimerAdbResult = {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error | null;
  timedOut?: boolean;
};

export type MicPrimerRuntime = {
  dexPath?: string;
  runAdb?: (
    serial: string,
    args: string[],
    options: { timeout: number; signal?: AbortSignal },
  ) => Promise<MicPrimerAdbResult>;
  spawnAdb?: (serial: string, args: string[]) => MicPrimerChild;
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

export type PrimeEmulatorMicOptions = {
  signal?: AbortSignal;
  readyTimeoutMs?: number;
  helperTimeoutMs?: number;
  exitTimeoutMs?: number;
  runtime?: MicPrimerRuntime;
};

function defaultRunAdb(
  serial: string,
  args: string[],
  options: { timeout: number; signal?: AbortSignal },
) {
  return execText("adb", ["-s", serial, ...args], {
    timeout: options.timeout,
    signal: options.signal,
    lane: "background",
  });
}

function defaultSpawnAdb(serial: string, args: string[]): MicPrimerChild {
  const child: ChildProcessByStdio<Writable, Readable, Readable> = spawn(
    "adb",
    ["-s", serial, ...args],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  return child;
}

function adbFailure(serial: string, args: string[], result: MicPrimerAdbResult): Error {
  const detail =
    result.stderr.trim() ||
    result.error?.message ||
    (result.timedOut ? "timed out" : `exit status ${result.status ?? "none"}`);
  return new Error(`adb ${args[0] ?? ""} failed on ${serial}: ${detail}`);
}

async function ensureRemoteDex(
  serial: string,
  dexPath: string,
  remotePath: string,
  runAdb: NonNullable<MicPrimerRuntime["runAdb"]>,
  signal?: AbortSignal,
): Promise<void> {
  const probe = await runAdb(serial, ["shell", "test", "-s", remotePath], {
    timeout: PRIME_ADB_TIMEOUT_MS,
    signal,
  });
  if (probe.status === 0 && !probe.error && !probe.timedOut) return;

  const tempPath = `${remotePath}.tmp.${process.pid}.${++tempCounter}`;
  const pushed = await runAdb(serial, ["push", dexPath, tempPath], {
    timeout: PRIME_ADB_TIMEOUT_MS,
    signal,
  });
  if (pushed.error || pushed.status !== 0 || pushed.timedOut) {
    throw adbFailure(serial, ["push", dexPath, tempPath], pushed);
  }
  const moved = await runAdb(serial, ["shell", "mv", "-f", tempPath, remotePath], {
    timeout: PRIME_ADB_TIMEOUT_MS,
    signal,
  });
  if (moved.error || moved.status !== 0 || moved.timedOut) {
    throw adbFailure(serial, ["shell", "mv", tempPath, remotePath], moved);
  }
}

/**
 * Starts the on-device `MicPrimer` helper, waits until it has read its first real PCM frames
 * (`READY`), runs `onReady` while the helper keeps reading from the mic, and then stops the
 * helper cleanly.
 */
export async function primeEmulatorMic(
  serial: string,
  onReady: () => Promise<void>,
  options: PrimeEmulatorMicOptions = {},
): Promise<void> {
  const { signal } = options;
  if (signal?.aborted) throw signal.reason ?? new Error("mic priming aborted");

  const runtime = options.runtime ?? {};
  const runAdb = runtime.runAdb ?? defaultRunAdb;
  const spawnAdb = runtime.spawnAdb ?? defaultSpawnAdb;
  const wait =
    runtime.wait ??
    ((ms, waitSignal) => sleep(ms, undefined, waitSignal ? { signal: waitSignal } : undefined));
  const readyTimeoutMs = options.readyTimeoutMs ?? PRIME_READY_TIMEOUT_MS;
  const helperTimeoutMs = options.helperTimeoutMs ?? PRIME_HELPER_TIMEOUT_MS;
  const exitTimeoutMs = options.exitTimeoutMs ?? PRIME_EXIT_TIMEOUT_MS;

  const { path: localDexPath, remotePath } = await resolveDexInfo(
    runtime.dexPath ?? MIC_PRIMER_DEX_PATH,
  );
  await ensureRemoteDex(serial, localDexPath, remotePath, runAdb, signal);
  if (signal?.aborted) throw signal.reason ?? new Error("mic priming aborted");

  const child = spawnAdb(serial, [
    "shell",
    `CLASSPATH=${remotePath}`,
    "app_process",
    "/",
    MIC_PRIMER_MAIN_CLASS,
    String(helperTimeoutMs),
  ]);

  let stderr = "";
  child.stderr.on("data", (chunk: Buffer | string) => {
    stderr += chunk.toString();
    if (stderr.length > 4_096) stderr = stderr.slice(-4_096);
  });

  let exited = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let spawnError: Error | null = null;
  let resolveExit!: () => void;
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  child.once("error", (error) => {
    spawnError = error;
    exited = true;
    resolveExit();
  });
  child.once("exit", (code, sig) => {
    exitCode = code;
    exitSignal = sig;
    exited = true;
    resolveExit();
  });

  const stopChild = () => {
    if (exited) return;
    try {
      child.stdin.write("STOP\n");
      child.stdin.end();
    } catch {}
  };
  const onAbort = () => {
    stopChild();
    if (!exited) {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    // Wait for `READY` on stdout, an early exit, an abort, or the ready timeout.
    await new Promise<void>((resolve, reject) => {
      let stdout = "";
      const timeoutAbort = new AbortController();
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        timeoutAbort.abort();
        child.stdout.off("data", onStdout);
        signal?.removeEventListener("abort", onReadyAbort);
        if (error) reject(error);
        else resolve();
      };
      const onStdout = (chunk: Buffer | string) => {
        stdout += chunk.toString();
        const lines = stdout.split(/\r?\n/);
        if (lines.some((line) => line.trim() === "READY")) {
          finish();
        }
      };
      const onReadyAbort = () => {
        finish(signal?.reason instanceof Error ? signal.reason : new Error("mic priming aborted"));
      };
      child.stdout.on("data", onStdout);
      signal?.addEventListener("abort", onReadyAbort, { once: true });
      void exitPromise.then(() => {
        if (settled) return;
        const detail =
          spawnError?.message ||
          stderr.trim() ||
          `exit ${exitCode ?? "none"}${exitSignal ? ` (${exitSignal})` : ""}`;
        finish(new Error(`mic primer exited before READY: ${detail}`));
      });
      void wait(readyTimeoutMs, timeoutAbort.signal).then(
        () =>
          finish(new Error(`mic primer timed out after ${readyTimeoutMs} ms waiting for READY`)),
        () => {},
      );
    });

    await onReady();
  } finally {
    signal?.removeEventListener("abort", onAbort);
    stopChild();
    if (!exited) {
      const exitWaitAbort = new AbortController();
      const timedOut = wait(exitTimeoutMs, exitWaitAbort.signal).then(
        () => true,
        () => false,
      );
      const didTimeout = await Promise.race([exitPromise.then(() => false), timedOut]);
      exitWaitAbort.abort();
      if (didTimeout && !exited) {
        try {
          child.kill("SIGKILL");
        } catch {}
        await exitPromise;
      }
    }
  }
}

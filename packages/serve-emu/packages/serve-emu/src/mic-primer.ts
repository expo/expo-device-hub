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
 * This module pushes our minimal {@code dist/mic-primer.dex} helper (built from
 * {@code android/mic-primer/src/dev/expo/serveemu/MicPrimer.java}) and starts it under
 * {@code app_process}. The helper opens an {@code AudioRecord}, waits until real frames arrive
 * from the guest capture path, prints {@code READY}, and keeps draining frames until the host
 * signals {@code STOP} after opening {@code injectAudio} and writing initial silence packets.
 *
 * Readiness is treated as a lease: if the helper exits prematurely or the bounded setup window
 * (strictly inside the helper's own deadline) expires before `onReady` completes, the lease
 * `AbortSignal` aborts immediately and {@link primeEmulatorMic} rejects with
 * {@link MicPrimerError}.
 */

const here = dirname(fileURLToPath(import.meta.url));
// `src/mic-primer.ts` → `<pkg>/dist`; `dist/mic-primer.js` → `<pkg>/dist`.
export const MIC_PRIMER_DEX_PATH = join(here, "..", "dist", "mic-primer.dex");
export const MIC_PRIMER_MAIN_CLASS = "dev.expo.serveemu.MicPrimer";

/** Timeout for waiting on the helper to print `READY`. */
export const PRIME_READY_TIMEOUT_MS = 5_000;
/** Upper bound passed to the on-device helper so it can never keep recording if the host dies. */
export const PRIME_HELPER_TIMEOUT_MS = 8_000;
/** Maximum host setup window after `READY`, strictly bounded inside the guest deadline. */
export const PRIME_SETUP_TIMEOUT_MS = 2_000;
/** Safety margin before the guest helper's own deadline expires. */
const PRIME_LEASE_MARGIN_MS = 500;
/** Timeout for individual `adb` file-staging commands. */
const PRIME_ADB_TIMEOUT_MS = 5_000;
/** How long to wait for the helper to exit cleanly after sending `STOP`. */
const PRIME_EXIT_TIMEOUT_MS = 1_500;

/**
 * Error originating from the on-device priming helper or its lease (distinct from gRPC errors
 * thrown inside `onReady`), allowing callers to fall back to the recording-wait path cleanly.
 */
export class MicPrimerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MicPrimerError";
  }
}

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
  now?: () => number;
};

export type PrimeEmulatorMicOptions = {
  signal?: AbortSignal;
  readyTimeoutMs?: number;
  helperTimeoutMs?: number;
  setupTimeoutMs?: number;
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

function adbFailure(serial: string, args: string[], result: MicPrimerAdbResult): MicPrimerError {
  const detail =
    result.stderr.trim() ||
    result.error?.message ||
    (result.timedOut ? "timed out" : `exit status ${result.status ?? "none"}`);
  return new MicPrimerError(`adb ${args[0] ?? ""} failed on ${serial}: ${detail}`);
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
 * (`READY`), runs `onReady(leaseSignal)` while the helper keeps reading from the mic, and then
 * stops the helper cleanly.
 *
 * `leaseSignal` aborts immediately if the caller aborts, if the helper exits before `onReady`
 * finishes, or if the bounded host setup window expires before the guest deadline.
 */
export async function primeEmulatorMic(
  serial: string,
  onReady: (leaseSignal: AbortSignal) => Promise<void>,
  options: PrimeEmulatorMicOptions = {},
): Promise<void> {
  const { signal } = options;
  if (signal?.aborted) throw signal.reason ?? new Error("mic priming aborted");

  const runtime = options.runtime ?? {};
  const runAdb = runtime.runAdb ?? defaultRunAdb;
  const spawnAdb = runtime.spawnAdb ?? defaultSpawnAdb;
  const now = runtime.now ?? (() => performance.now());
  const wait =
    runtime.wait ??
    ((ms, waitSignal) => sleep(ms, undefined, waitSignal ? { signal: waitSignal } : undefined));
  const readyTimeoutMs = options.readyTimeoutMs ?? PRIME_READY_TIMEOUT_MS;
  const helperTimeoutMs = options.helperTimeoutMs ?? PRIME_HELPER_TIMEOUT_MS;
  const setupTimeoutMs = options.setupTimeoutMs ?? PRIME_SETUP_TIMEOUT_MS;
  const exitTimeoutMs = options.exitTimeoutMs ?? PRIME_EXIT_TIMEOUT_MS;

  let localDexPath: string;
  let remotePath: string;
  try {
    const info = await resolveDexInfo(runtime.dexPath ?? MIC_PRIMER_DEX_PATH);
    localDexPath = info.path;
    remotePath = info.remotePath;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new MicPrimerError(`unable to load mic primer DEX: ${detail}`);
  }
  await ensureRemoteDex(serial, localDexPath, remotePath, runAdb, signal);
  if (signal?.aborted) throw signal.reason ?? new Error("mic priming aborted");

  const helperStartedAt = now();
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
  let stopping = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let spawnError: Error | null = null;
  let resolveExit!: () => void;
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  const exitDetail = () =>
    spawnError?.message ||
    stderr.trim() ||
    `exit ${exitCode ?? "none"}${exitSignal ? ` (${exitSignal})` : ""}`;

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
    stopping = true;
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
        finish(new MicPrimerError(`mic primer exited before READY: ${exitDetail()}`));
      });
      void wait(readyTimeoutMs, timeoutAbort.signal).then(
        () =>
          finish(
            new MicPrimerError(`mic primer timed out after ${readyTimeoutMs} ms waiting for READY`),
          ),
        () => {},
      );
    });

    if (exited) {
      throw new MicPrimerError(`mic primer exited before attachment started: ${exitDetail()}`);
    }

    const remainingGuestMs = helperTimeoutMs - (now() - helperStartedAt) - PRIME_LEASE_MARGIN_MS;
    if (remainingGuestMs <= 0) {
      throw new MicPrimerError("mic primer lease expired before attachment started");
    }
    const leaseWindowMs = Math.min(setupTimeoutMs, remainingGuestMs);

    const leaseAbort = new AbortController();
    const leaseTimerAbort = new AbortController();
    const leaseSignal = signal ? AbortSignal.any([signal, leaseAbort.signal]) : leaseAbort.signal;

    const leaseFailure = new Promise<never>((_resolve, reject) => {
      const failLease = (error: MicPrimerError) => {
        if (!leaseAbort.signal.aborted) leaseAbort.abort(error);
        reject(error);
      };
      void exitPromise.then(() => {
        if (stopping) return;
        failLease(
          new MicPrimerError(`mic primer exited before attachment completed: ${exitDetail()}`),
        );
      });
      void wait(leaseWindowMs, leaseTimerAbort.signal).then(
        () => {
          if (stopping) return;
          failLease(
            new MicPrimerError(
              `mic primer lease expired after ${Math.round(leaseWindowMs)} ms before attachment completed`,
            ),
          );
        },
        () => {},
      );
    });
    // Prevent unhandled rejection if onReady settles first.
    leaseFailure.catch(() => {});

    try {
      const callbackPromise = onReady(leaseSignal);
      // Avoid unhandled rejection if leaseFailure wins the race while onReady finishes cleanup.
      callbackPromise.catch(() => {});
      await Promise.race([callbackPromise, leaseFailure]);
      if (exited) {
        throw new MicPrimerError(`mic primer exited before attachment completed: ${exitDetail()}`);
      }
      if (leaseAbort.signal.aborted) {
        throw leaseAbort.signal.reason;
      }
    } finally {
      stopping = true;
      leaseTimerAbort.abort();
    }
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

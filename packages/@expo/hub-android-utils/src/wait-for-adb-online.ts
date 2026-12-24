import { homedir } from "node:os";
import { runAdbEmuAvdName } from "./adb";
import { type AndroidUtilsError, type AndroidUtilsResult, reportError, result } from "./errors";
import { listOnlineDeviceSerials } from "./list-online-device-serials";
import { parseEmuAvdName } from "./parse-emu-avd-name";
import { resolveAdbPath } from "./sdk-paths";
import type { ListAdbSerialsFn } from "./wait-for-adb-offline";

/** Default delay between adb-online polls in {@link waitForAdbOnline}. */
export const BOOT_POLL_INTERVAL_MS = 1500;

/** Maximum time allowed for a single `adb -s <serial> emu avd name` probe. */
export const AVD_NAME_TIMEOUT_MS = 5_000;

/** Reads the running AVD name for an online emulator serial. Must honor `timeoutMs` and `signal`. */
export type ReadAvdNameFn = (
  serial: string,
  options: { timeoutMs: number; signal?: AbortSignal },
) => Promise<AndroidUtilsResult<string | null>>;

const readEmulatorAvdName: ReadAvdNameFn = async (serial, options) => {
  const adb = resolveAdbPath(process.env, homedir());
  const named = await runAdbEmuAvdName(adb, serial, options);
  if (named.error) return result(null, named.error);
  const avdName = parseEmuAvdName(named.value);
  if (avdName === null) {
    return result(
      null,
      reportError(
        `[android-utils] Unexpected \`adb -s ${serial} emu avd name\` output:`,
        named.value ?? "",
      ),
    );
  }
  return result(avdName);
};

/** Options for {@link waitForAdbOnline}; the first two are injectable for testing. */
export interface WaitForAdbOnlineOptions {
  /** Online serial lister to poll. Defaults to {@link listOnlineDeviceSerials}. */
  listSerialsFn?: ListAdbSerialsFn;
  /** Target emulator AVD name reader. Defaults to `adb -s <serial> emu avd name`. */
  readAvdNameFn?: ReadAvdNameFn;
  /** Delay between polls in ms. Defaults to {@link BOOT_POLL_INTERVAL_MS}. */
  pollIntervalMs?: number;
  /** Stops the wait early (resolving `null`), e.g. once the emulator process died. */
  signal?: AbortSignal;
}

const EXPIRED = Symbol("expired");

/** Resolve `EXPIRED` after `ms`, or immediately on `signal` abort. */
function startExpiry(
  ms: number,
  signal: AbortSignal | undefined,
): { promise: Promise<typeof EXPIRED>; cancel: () => void } {
  let cancel = () => {};
  const promise = new Promise<typeof EXPIRED>((resolve) => {
    const expire = () => {
      cancel();
      resolve(EXPIRED);
    };
    if (signal?.aborted) {
      expire();
      return;
    }
    const timer = setTimeout(expire, ms);
    cancel = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", expire);
    };
    signal?.addEventListener("abort", expire, { once: true });
  });
  return { promise, cancel };
}

/** Await a probe, returning `EXPIRED` once `timeoutMs` elapses or `signal` aborts. */
async function raceWithExpiry<T>(
  task: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<T | typeof EXPIRED> {
  // Prevent an unhandled rejection if expiry wins before a late failure.
  task.catch(() => {});
  const expiry = startExpiry(timeoutMs, signal);
  try {
    return await Promise.race([task, expiry.promise]);
  } finally {
    expiry.cancel();
  }
}

/**
 * Poll `adb devices -l` until the emulator at `serial` is online and its AVD
 * name can be read via `adb -s <serial> emu avd name`, or time out.
 *
 * Targets emulator serials only and never calls `avdmanager` or `getprop`, so
 * unrelated devices that fail inspection or hang cannot abort or stall the
 * wait. A caller that booted an AVD on `serial` compares the returned name
 * because another emulator may already hold the port.
 *
 * A listing failure returns immediately in `error`. Target AVD name failures
 * (including `KO` or empty replies) are retried until the deadline, returning
 * the last name error alongside `null` if the target remained online without a
 * readable name. Cancellation returns `result(null)`.
 */
export async function waitForAdbOnline(
  serial: string,
  timeoutMs: number,
  {
    listSerialsFn = listOnlineDeviceSerials,
    readAvdNameFn = readEmulatorAvdName,
    pollIntervalMs = BOOT_POLL_INTERVAL_MS,
    signal,
  }: WaitForAdbOnlineOptions = {},
): Promise<AndroidUtilsResult<string | null>> {
  const deadline = Date.now() + timeoutMs;
  let lastError: AndroidUtilsError | null = null;
  while (Date.now() < deadline) {
    if (signal?.aborted) return result(null);
    try {
      const remainingForList = Math.max(1, deadline - Date.now());
      const listed = await raceWithExpiry(
        listSerialsFn({ timeoutMs: remainingForList, signal }),
        remainingForList,
        signal,
      );
      if (signal?.aborted) return result(null);
      if (listed === EXPIRED) return result(null, lastError);
      if (listed.error) return result(null, listed.error);

      if (listed.value.includes(serial)) {
        const remainingForName = deadline - Date.now();
        if (remainingForName <= 0) return result(null, lastError);
        const nameTimeoutMs = Math.min(AVD_NAME_TIMEOUT_MS, remainingForName);
        const named = await raceWithExpiry(
          readAvdNameFn(serial, { timeoutMs: nameTimeoutMs, signal }),
          remainingForName,
          signal,
        );
        if (signal?.aborted) return result(null);
        if (named === EXPIRED) return result(null, lastError);
        if (named.value !== null) return result(named.value);
        lastError = named.error;
      } else {
        lastError = null;
      }
    } catch (error) {
      if (signal?.aborted) return result(null);
      return result(
        null,
        reportError("[android-utils] Failed to poll devices while waiting for adb:", error),
      );
    }
    const waitMs = Math.min(pollIntervalMs, deadline - Date.now());
    if (waitMs <= 0) break;
    await startExpiry(waitMs, signal).promise;
  }
  return result(null, signal?.aborted ? null : lastError);
}

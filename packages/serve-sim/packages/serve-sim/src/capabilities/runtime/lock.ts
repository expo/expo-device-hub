import { join } from "path";
import { ensureStateDir } from "../../state-paths";
import { STATE_LOCK_POLL_MS, withStateLock, withStateLockSync } from "../../state-lock";
import { canonicalDeviceKey } from "./state";

// Allow time for the holder to build, terminate, and relaunch an app.
const LOCK_TIMEOUT_MS = 90_000;
// An exit listener cannot wait for long. A lock held past this is left for the next session or reboot.
export const EXIT_LOCK_TIMEOUT_MS = 5_000;
export const LOCK_POLL_MS = STATE_LOCK_POLL_MS;

function lockFile(udid: string): string {
  return join(ensureStateDir(), `launch-${canonicalDeviceKey(udid)}.lock`);
}

const pendingLaunchUpdates = new Set<Promise<unknown>>();

export class LaunchStateLockTimeoutError extends Error {}

export async function waitForLaunchUpdates(): Promise<void> {
  while (pendingLaunchUpdates.size) await Promise.allSettled(pendingLaunchUpdates);
}

export function withLaunchStateLock<T>(udid: string, fn: () => Promise<T>): Promise<T> {
  const update = acquireLaunchStateLock(udid, fn);
  pendingLaunchUpdates.add(update);
  return update.finally(() => pendingLaunchUpdates.delete(update));
}

async function acquireLaunchStateLock<T>(udid: string, fn: () => Promise<T>): Promise<T> {
  const path = lockFile(udid);
  return withStateLock(
    path,
    LOCK_TIMEOUT_MS,
    () =>
      new LaunchStateLockTimeoutError(
        `Timed out after ${LOCK_TIMEOUT_MS / 1000}s waiting to update the launch state for ` +
          `${udid}. Another serve-sim command on this machine is holding ${path}. A lock left by ` +
          `a dead process is reclaimed on its own, so wait for that command to finish.`,
      ),
    fn,
  );
}

/** A synchronous update could not take the lock: another process held it, or an update in this process does. */
export class LaunchStateLockedError extends Error {
  constructor(
    message: string,
    public readonly heldByThisProcess: boolean,
  ) {
    super(message);
  }
}

export function withLaunchStateLockSync<T>(
  udid: string,
  fn: () => T,
  timeoutMs = LOCK_TIMEOUT_MS,
): T {
  const path = lockFile(udid);
  return withStateLockSync(
    path,
    timeoutMs,
    () =>
      new LaunchStateLockedError(
        `Could not release launch state for ${udid}: ${path} is still locked. Retry cleanup after the active command finishes.`,
        false,
      ),
    () =>
      new LaunchStateLockedError(
        `Cannot release launch state for ${udid} while this process is updating it. Run cleanup again after the command finishes.`,
        true,
      ),
    fn,
  );
}

import {
  configureCapability,
  isCapabilityArmed,
  isCapabilityEnabled,
  readLaunchState,
  rearmCapabilityLoader,
  releaseCapabilityOwnership,
  releaseSession,
  releaseSessionSync,
} from "./manager";
import { LaunchStateLockedError } from "./lock";
import type { CapabilityDefinition } from "./capability";
import { createCapabilitySession, type CapabilitySessionBackend } from "./session";

// An exit listener cannot wait for long. A lock that another process holds past this is left to
// that process, which drops this process's records once it is gone.
const EXIT_LOCK_TIMEOUT_MS = 5_000;

const setUpInProcess = new Set<string>();
let releasesOnExit = false;

function ownedByThisProcess(udid: string): boolean {
  const state = readLaunchState(udid);
  return (
    !!state &&
    (Object.values(state.capabilities).some(({ ownerPids }) => ownerPids.includes(process.pid)) ||
      (state.sessionPids ?? []).includes(process.pid))
  );
}

/**
 * The process that sets up the loader removes it (LLP 0007). The middleware does not own the
 * host's signals, so it releases on `exit`, which a host such as the Hub reaches with
 * `process.exit`. `dispose()` releases earlier; a device it already released is skipped.
 */
function releaseOnExit(udid: string): void {
  setUpInProcess.add(udid);
  if (releasesOnExit) return;
  releasesOnExit = true;
  process.on("exit", () => {
    for (const device of setUpInProcess) {
      if (!ownedByThisProcess(device)) continue;
      try {
        releaseSessionSync(device, process.pid, () => {}, EXIT_LOCK_TIMEOUT_MS);
      } catch (error) {
        console.error(
          `[serve-sim] Could not release capabilities on ${device} at exit: ${exitReleaseFailure(error)}`,
        );
      }
    }
  });
}

// The lock errors tell a running command to retry later, which a process that is exiting cannot do.
function exitReleaseFailure(error: unknown): string {
  if (!(error instanceof LaunchStateLockedError))
    return error instanceof Error ? error.message : String(error);
  const holder = error.heldByThisProcess
    ? "an update in this process still holds the device lock"
    : `another process held the device lock for ${EXIT_LOCK_TIMEOUT_MS / 1000} s`;
  return `${holder}. The loader can stay until the simulator reboots or serve-sim sets it up again.`;
}

const backend: CapabilitySessionBackend = {
  ownerPid: process.pid,
  configure: (udid, definition, enabled, preserveOtherOwners, armSession) =>
    configureCapability(udid, definition, {
      enabled,
      relaunch: false,
      preserveOtherOwners,
      armSession,
    }),
  releaseOwnership: (udid, name) => releaseCapabilityOwnership(udid, name, process.pid),
  isEnabled: (...args) => isCapabilityEnabled(...args),
  isArmed: (...args) => isCapabilityArmed(...args),
  readState: (...args) => readLaunchState(...args),
  rearm: (...args) => rearmCapabilityLoader(...args),
  release: (udid) => releaseSession(udid, process.pid, () => {}),
  acquired: releaseOnExit,
};

export function createHostCapabilitySession(
  definition: CapabilityDefinition,
  enabled = true,
  options: { now?: () => number; openedDevices?: Set<string>; preserveOtherOwners?: boolean } = {},
) {
  return createCapabilitySession(definition, enabled, backend, options);
}

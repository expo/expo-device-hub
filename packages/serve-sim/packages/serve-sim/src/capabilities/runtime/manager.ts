import { existsSync, readFileSync, rmSync, unlinkSync } from "fs";
import { basename } from "path";
import { capabilitiesToApply, capabilityDefinition } from "./registry";
import type { CapabilityContext, CapabilityDefinition, CapabilityOverrides } from "./capability";
import {
  prepareCapability,
  notifyPreparationFailure,
  rollbackPreparations,
  type CapabilityPreparation,
} from "./resources";
import {
  assertCapabilityLoaderBuilt,
  capabilityConfigPath,
  capabilityLoaderAbi,
  capabilityLoaderPath,
  managedStartupDylibs,
  writeManagedStartupDylibs,
  commitCapabilityConfig,
  renderCapabilityConfig,
  assertResidentConfigRetained,
  assertResidentMetadataPresent,
} from "./config";
import {
  type Capability,
  type RecordedCapability,
  type LaunchState,
  type SimulatorBootIdentity,
  readLaunchState,
  clearLaunchState,
  writeLaunchState,
  ownerIsGone,
  assertDeviceOwnership,
} from "./state";
import {
  withLaunchStateLock,
  withLaunchStateLockSync,
  waitForLaunchUpdates,
  LOCK_POLL_MS,
} from "./lock";
import { isDeviceNotBooted, shutdownDevice, getDeviceState } from "../../device";
import { simctl, simctlSync } from "../../simctl";
import { timeStartup } from "../../startup-timing";
import { additionalDylibs } from "./additional-dylibs";
import { relaunchTarget } from "../../app-launch-host";
import { assertEgressSessionOwner } from "../../egress-resources";
import { checkResidentEgressBootUnlocked } from "../../egress";

export {
  type Capability,
  type RecordedCapability,
  readLaunchState,
  clearLaunchState,
} from "./state";
export {
  MAX_CONFIG_BYTES,
  formatCapabilityConfig,
  renderCapabilityConfig,
  capabilityConfigPath,
  capabilityLoaderDir,
  capabilityLoaderPath,
} from "./config";
export { waitForLaunchUpdates } from "./lock";

const CAPABILITY_LOADER_NAME = "libServeSimCapabilityLoader.dylib";
const INSERT = "DYLD_INSERT_LIBRARIES";
const CONFIG_VAR = "SERVE_SIM_CAPABILITIES_CONFIG";
// @ref LLP 0011#boot-is-a-readiness-barrier — a just-booted iOS 27 simulator can take more than 15 s per spawn.
const LOADER_SPAWN_TIMEOUT_MS = 30_000;

/** Same launchd_sim identity used by simulator UI settings; changes on reboot. */
export async function capabilityBootSession(
  udid: string,
  read: (args: string[]) => Promise<string> = (args) => simctl(args, 15_000),
): Promise<string> {
  const boot = (await read(["spawn", udid, "launchctl", "managerpid"])).trim();
  if (!/^\d+$/.test(boot)) {
    throw new Error(
      `Could not identify the boot session for simulator ${udid}. Make sure it is booted and try again.`,
    );
  }
  return boot;
}

/**
 * This process's record of the loader ABI it arms. A resident boot arms a pinned copy whose ABI
 * can be unknown; then the process records none, so a clock command refuses it.
 */
function withArmedLoaderAbi(
  abis: Record<number, number> | undefined,
  udid: string,
): Record<number, number> {
  const next = { ...abis };
  const abi = capabilityLoaderAbi(udid);
  if (abi === undefined) delete next[process.pid];
  else next[process.pid] = abi;
  return next;
}

function releaseLaunchStateUnlocked(
  udid: string,
  ownerPid: number,
  onRelease?: (capability: RecordedCapability) => void,
): boolean {
  const previous = readLaunchState(udid, ownerPid);
  if (!previous) return false;
  const kept: Record<string, RecordedCapability> = {};
  const released: RecordedCapability[] = [];
  for (const [name, record] of Object.entries(previous.capabilities)) {
    if (!record.ownerPids.includes(ownerPid)) {
      kept[name] = record;
      continue;
    }
    const owners = record.ownerPids.filter((pid) => pid !== ownerPid);
    if (owners.length > 0) kept[name] = { ...record, ownerPids: owners };
    else released.push(record);
  }
  const sessionPids = previous.sessionPids?.filter((pid) => pid !== ownerPid);
  if (previous.sessionLoaderAbis) delete previous.sessionLoaderAbis[ownerPid];
  const exclusivePid = previous.exclusivePid;
  if (exclusivePid === ownerPid || (exclusivePid !== undefined && ownerIsGone(exclusivePid)))
    delete previous.exclusivePid;
  for (const record of released) onRelease?.(record);
  if (
    Object.keys(kept).length === 0 &&
    !sessionPids?.length &&
    previous.exclusivePid === undefined
  ) {
    clearLaunchState(udid);
    return false;
  }
  const state: LaunchState = {
    ...previous,
    capabilities: kept,
    ...(sessionPids ? { sessionPids } : {}),
  };
  writeLaunchState(udid, state);
  commitCapabilityConfig(udid, renderCapabilityConfig(state));
  return true;
}

export function releaseLaunchState(udid: string, ownerPid: number): boolean {
  return withLaunchStateLockSync(udid, () => releaseLaunchStateUnlocked(udid, ownerPid));
}

/** Reserve before native preparation; publication and retirement honor the same device lock. */
export async function reserveDeviceSession(udid: string, signal?: AbortSignal): Promise<void> {
  await withLaunchStateLock(udid, async () => {
    signal?.throwIfAborted();
    assertDeviceOwnership(udid, process.pid);
    recordDeviceSessionUnlocked(udid, { exclusive: true });
  });
}

/** The caller must hold the device lock and have checked ownership. */
export function recordDeviceSessionUnlocked(
  udid: string,
  { exclusive }: { exclusive: boolean },
): void {
  const previous = readLaunchState(udid) ?? { launchArgs: [], capabilities: {} };
  writeLaunchState(udid, {
    ...previous,
    ...(exclusive ? { exclusivePid: process.pid } : {}),
    sessionPids: [...new Set([...(previous.sessionPids ?? []), process.pid])],
  });
  armedHere.add(udid);
}

export function releaseSessionSync(
  udid: string,
  ownerPid: number,
  onRelease: (capability: RecordedCapability) => void,
  lockTimeoutMs?: number,
): void {
  withLaunchStateLockSync(
    udid,
    () => {
      const previousStartup = managedStartupDylibs(udid);
      const othersRemain = releaseLaunchStateUnlocked(udid, ownerPid, onRelease);
      if (!othersRemain) removeCapabilityLoaderSync(udid);
      else removeReleasedStartupSync(udid, previousStartup);
      armedHere.delete(udid);
    },
    lockTimeoutMs,
  );
}

export async function releaseSession(
  udid: string,
  ownerPid: number,
  onRelease: (capability: RecordedCapability) => void,
  options: { shutdown?: boolean } = {},
): Promise<void> {
  await waitForLaunchUpdates();
  await withLaunchStateLock(udid, async () => {
    if (options.shutdown) {
      // Keep ownership and configuration until native shutdown is confirmed under this lock.
      assertDeviceOwnership(udid, ownerPid);
      await shutdownDevice(udid);
      if ((await getDeviceState(udid)) !== "Shutdown")
        throw new Error(`Simulator ${udid} did not shut down.`);
    }
    const previousStartup = managedStartupDylibs(udid);
    const othersRemain = releaseLaunchStateUnlocked(udid, ownerPid, onRelease);
    if (options.shutdown) {
      // launchd's environment died with the device; only local ownership files remain.
      writeManagedStartupDylibs(udid, []);
      rmSync(capabilityConfigPath(udid), { force: true });
    } else if (!othersRemain) {
      try {
        await removeCapabilityLoader(udid, { requireConfigUnset: true });
      } catch (error) {
        if (!isDeviceNotBooted(error)) throw error;
        writeManagedStartupDylibs(udid, []);
        rmSync(capabilityConfigPath(udid), { force: true });
      }
    } else {
      await removeReleasedStartup(udid, previousStartup);
    }
    armedHere.delete(udid);
  });
}

/**
 * Clears the launch environment files of a Simulator after an ownerless shutdown, such as a stop
 * from the preview grid. launchd's environment died with the device. Every capability record
 * stays: a standalone feed and the capabilities of a live session must apply again when the
 * device starts, and their host helpers keep running for that. Re-checks under the device lock
 * that the Simulator is still shut down and that no other exclusive session claimed it.
 */
// @ref LLP 0026#ios-host-side-helper-lifecycle — rule 7: a grid stop keeps the mic record and its helper
export async function retainCapabilitiesAfterShutdown(udid: string): Promise<void> {
  await waitForLaunchUpdates();
  await withLaunchStateLock(udid, async () => {
    if ((await getDeviceState(udid)) !== "Shutdown") return;
    const previous = readLaunchState(udid);
    if (
      previous?.exclusivePid !== undefined &&
      previous.exclusivePid !== process.pid &&
      !ownerIsGone(previous.exclusivePid)
    ) {
      return;
    }
    let ownedByCurrentProcess = false;
    if (previous) {
      const records = Object.values(previous.capabilities);
      if (
        records.length === 0 &&
        !previous.sessionPids?.length &&
        previous.exclusivePid === undefined
      ) {
        clearLaunchState(udid);
      } else {
        ownedByCurrentProcess =
          previous.exclusivePid === process.pid ||
          (previous.sessionPids?.includes(process.pid) ?? false) ||
          records.some((record) => record.ownerPids.includes(process.pid));
      }
    }
    writeManagedStartupDylibs(udid, []);
    rmSync(capabilityConfigPath(udid), { force: true });
    // Keep the device in armedHere while this process owns a session or a record on it, so
    // session teardown still releases them and stops their detached helpers.
    if (!ownedByCurrentProcess) armedHere.delete(udid);
  });
}

export async function stopLaunchSession(
  udid: string,
  ownerPid: number,
  onRelease: (capability: RecordedCapability) => void,
): Promise<void> {
  if (!Number.isInteger(ownerPid) || ownerPid <= 0 || ownerPid === process.pid) {
    throw new Error(`Cannot stop session with invalid owner pid ${ownerPid}.`);
  }
  try {
    process.kill(ownerPid, "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
  const deadline = Date.now() + 60_000;
  while (!ownerIsGone(ownerPid)) {
    if (Date.now() >= deadline) {
      throw new Error(
        `Session ${ownerPid} on ${udid} did not stop within 60 seconds. Its launch state was preserved; wait for shutdown to finish and retry.`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
  }
  await releaseSession(udid, ownerPid, onRelease);
}

/**
 * `SIMCTL_CHILD_*` variables reach the app simctl launches. The insert has to
 * carry the capability dylib itself, so a swizzle is in place before the app's
 * own code runs, and the capability loader, because simctl's value replaces the
 * device-wide one for this process and would otherwise drop every other
 * capability.
 */
export function childLaunchEnv(
  dylib: string,
  capabilityEnv: Record<string, string>,
): Record<string, string> {
  return {
    SIMCTL_CHILD_DYLD_INSERT_LIBRARIES: [
      ...new Set([dylib, capabilityLoaderPath(), ...additionalDylibs()]),
    ].join(":"),
    ...Object.fromEntries(
      Object.entries(capabilityEnv).map(([key, value]) => [`SIMCTL_CHILD_${key}`, value]),
    ),
  };
}

const armedHere = new Set<string>();

export function devicesArmedHere(): string[] {
  return [...armedHere];
}

// DYLD_INSERT_LIBRARIES is a colon-separated list. Another tool may already
// have one set, so add and remove only our own entry.
function isCapabilityLoaderPath(path: string): boolean {
  const name = basename(path);
  // Recognize sessions started before the capability-loader rename.
  return name === CAPABILITY_LOADER_NAME || name === "libServeSimTrampoline.dylib";
}

function withoutOurs(current: string, startupDylibs: string[] = []): string[] {
  const caller = new Set(additionalDylibs());
  return current
    .split(":")
    .filter(
      (entry) =>
        entry !== "" &&
        (caller.has(entry) || (!isCapabilityLoaderPath(entry) && !startupDylibs.includes(entry))),
    );
}

async function readInsert(udid: string, timeout = 15_000): Promise<string> {
  return simctl(["spawn", udid, "launchctl", "getenv", INSERT], timeout);
}

function startupDylibs(capabilities: Record<string, Capability>): string[] {
  return Object.values(capabilities)
    .filter(
      (capability) =>
        capability.loadPhase === "startup" || capability.loadPhase === "startupAndDeferred",
    )
    .map((capability) => capability.dylib);
}

async function armInsert(
  udid: string,
  dylib: string,
  capabilities: Record<string, Capability> = readLaunchState(udid)?.capabilities ?? {},
  previousStartup = managedStartupDylibs(udid),
  configPath?: string,
  verifyBoot?: () => Promise<unknown>,
): Promise<void> {
  const desired = startupDylibs(capabilities);
  // Read the insert fresh: another tool may have changed it since any earlier snapshot.
  const insert = await readInsert(udid, LOADER_SPAWN_TIMEOUT_MS);
  if (verifyBoot) await verifyBoot();
  const retained = withoutOurs(insert, previousStartup);
  const next = [...new Set([...retained, dylib, ...desired, ...additionalDylibs()])].join(":");
  writeManagedStartupDylibs(udid, [...previousStartup, ...desired]);
  // Each launchctl call costs a simctl spawn, so skip values that are already set.
  if (configPath !== capabilityConfigPath(udid)) {
    await simctl(
      ["spawn", udid, "launchctl", "setenv", CONFIG_VAR, capabilityConfigPath(udid)],
      LOADER_SPAWN_TIMEOUT_MS,
    );
    if (insert !== next && verifyBoot) await verifyBoot();
  }
  if (insert !== next)
    await simctl(["spawn", udid, "launchctl", "setenv", INSERT, next], LOADER_SPAWN_TIMEOUT_MS);
  writeManagedStartupDylibs(udid, desired);
  armedHere.add(udid);
}

export class CapabilityRollbackError extends AggregateError {}

interface CapabilityLaunchSnapshot {
  config: string | null;
  configPath: string;
  insert: string;
  startupDylibs: string[];
}

export function residentBootVerifier(
  udid: string,
  state: LaunchState | null,
  expected?: SimulatorBootIdentity,
): (() => Promise<unknown>) | undefined {
  const resident = state?.capabilities.egressGuard?.resident;
  if (!resident && !expected) return;
  const boot = expected ?? resident?.boot;
  if (!boot) throw new Error(`Resident Simulator boot identity is unavailable on ${udid}`);
  return () => checkResidentEgressBootUnlocked(udid, boot);
}

async function snapshotCapabilityLaunch(
  udid: string,
  verifyBoot?: () => Promise<unknown>,
): Promise<CapabilityLaunchSnapshot> {
  let config: string | null = null;
  try {
    config = readFileSync(capabilityConfigPath(udid), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const startupDylibs = managedStartupDylibs(udid);
  const insert = await readInsert(udid, LOADER_SPAWN_TIMEOUT_MS);
  const configPath = (
    await simctl(["spawn", udid, "launchctl", "getenv", CONFIG_VAR], LOADER_SPAWN_TIMEOUT_MS)
  ).trim();
  if (verifyBoot) await verifyBoot();
  return { config, configPath, insert, startupDylibs };
}

async function restoreLaunchEnvironment(udid: string, name: string, value: string): Promise<void> {
  const update = value ? ["setenv", name, value] : ["unsetenv", name];
  await simctl(["spawn", udid, "launchctl", ...update], LOADER_SPAWN_TIMEOUT_MS);
}

async function restoreCapabilityLaunch(
  udid: string,
  previous: CapabilityLaunchSnapshot,
  attemptedStartupDylibs: string[],
  verifyBoot?: () => Promise<unknown>,
): Promise<void> {
  writeManagedStartupDylibs(udid, [...previous.startupDylibs, ...attemptedStartupDylibs]);
  if (previous.config === null) {
    // A first commit that failed may never have written the file; restoring "no config" is done then.
    rmSync(capabilityConfigPath(udid), { force: true });
  } else {
    commitCapabilityConfig(udid, previous.config);
  }
  const verifyRestore = async () => {
    try {
      await verifyBoot?.();
    } catch (cause) {
      throw new Error(`Skipped launch environment rollback on ${udid}: ${String(cause)}`, {
        cause,
      });
    }
  };
  if (verifyBoot) await verifyRestore();
  await restoreLaunchEnvironment(udid, CONFIG_VAR, previous.configPath);
  if (verifyBoot) await verifyRestore();
  await restoreLaunchEnvironment(udid, INSERT, previous.insert);
  writeManagedStartupDylibs(udid, previous.startupDylibs);
}

function validateStartupDylibs(paths: string[]): void {
  for (const path of paths) {
    if (!existsSync(path)) {
      throw new Error(
        `Startup capability not built: ${path}. Rebuild the native artifacts before enabling it.`,
      );
    }
  }
}

interface PreparedCapabilityLaunch {
  state: LaunchState;
  config: string;
  startupDylibs: string[];
}

async function prepareCapabilityLaunch(
  udid: string,
  state: LaunchState,
  requested: readonly Capability[] = [],
): Promise<PreparedCapabilityLaunch> {
  const scoped = Object.values(state.capabilities).some(
    (capability) => capability.bootSession !== undefined || capability.name === "clock",
  );
  if (scoped) {
    const boot = await capabilityBootSession(udid);
    if (
      requested.some(
        (capability) => capability.bootSession !== undefined && capability.bootSession !== boot,
      )
    ) {
      throw new Error(
        `Simulator ${udid} restarted while its capability was prepared; retry the command.`,
      );
    }
    state = {
      ...state,
      capabilities: Object.fromEntries(
        Object.entries(state.capabilities).filter(([, capability]) =>
          capability.bootSession === undefined
            ? capability.name !== "clock"
            : capability.bootSession === boot,
        ),
      ),
    };
  }
  const config = renderCapabilityConfig(state);
  assertResidentConfigRetained(udid, config);
  const desiredStartupDylibs = startupDylibs(state.capabilities);
  validateStartupDylibs(desiredStartupDylibs);
  return { state, config, startupDylibs: desiredStartupDylibs };
}

async function publishLaunchState(
  udid: string,
  state: LaunchState,
  snapshot?: CapabilityLaunchSnapshot,
  requested: readonly Capability[] = [],
): Promise<void> {
  await publishPreparedCapabilityLaunch(
    udid,
    await prepareCapabilityLaunch(udid, state, requested),
    snapshot,
  );
}

async function publishPreparedCapabilityLaunch(
  udid: string,
  { state, config, startupDylibs: desiredStartupDylibs }: PreparedCapabilityLaunch,
  snapshot?: CapabilityLaunchSnapshot,
  verifyBoot?: () => Promise<unknown>,
): Promise<void> {
  verifyBoot ??= residentBootVerifier(udid, state);
  const previous = snapshot ?? (await snapshotCapabilityLaunch(udid, verifyBoot));
  // Running apps' loaders watch the config. Removals go out before arming, so an app launched
  // next cannot load a withdrawn capability. Additions wait until launchd accepts the insert, so
  // a failed update never lets a running app load something rollback cannot take back.
  const published = readLaunchState(udid)?.capabilities ?? {};
  const kept = Object.fromEntries(
    Object.entries(state.capabilities).filter(
      ([name, capability]) => JSON.stringify(published[name]) === JSON.stringify(capability),
    ),
  );
  const withdrawnOnly = renderCapabilityConfig({ ...state, capabilities: kept });

  try {
    commitCapabilityConfig(udid, withdrawnOnly);
    await armInsert(
      udid,
      capabilityLoaderPath(udid),
      state.capabilities,
      previous.startupDylibs,
      previous.configPath,
      verifyBoot,
    );
    if (config !== withdrawnOnly) commitCapabilityConfig(udid, config);
    writeLaunchState(udid, state);
  } catch (error) {
    try {
      await restoreCapabilityLaunch(udid, previous, desiredStartupDylibs, verifyBoot);
    } catch (rollbackError) {
      throw new CapabilityRollbackError(
        [error, rollbackError],
        `Could not restore capability launch state on ${udid}. Retry cleanup before launching apps.`,
      );
    }
    throw error;
  }
}

function nextStartupInsert(current: string, removed: string[]): string {
  const caller = new Set(additionalDylibs());
  return current
    .split(":")
    .filter((path) => path !== "" && (caller.has(path) || !removed.includes(path)))
    .join(":");
}

function removeReleasedStartupSync(udid: string, previousStartup: string[]): void {
  const desired = startupDylibs(readLaunchState(udid)?.capabilities ?? {});
  const removed = previousStartup.filter((path) => !desired.includes(path));
  if (removed.length === 0) return;
  try {
    const current = simctlSync(["spawn", udid, "launchctl", "getenv", INSERT], 15_000);
    const next = nextStartupInsert(current, removed);
    simctlSync(
      next
        ? ["spawn", udid, "launchctl", "setenv", INSERT, next]
        : ["spawn", udid, "launchctl", "unsetenv", INSERT],
      15_000,
    );
    writeManagedStartupDylibs(udid, desired);
  } catch (error) {
    if (isDeviceNotBooted(error)) {
      // launchd's environment died with the device; only the tracked startup list remains.
      writeManagedStartupDylibs(udid, desired);
      return;
    }
    throw error;
  }
}

async function removeReleasedStartup(udid: string, previousStartup: string[]): Promise<void> {
  const desired = startupDylibs(readLaunchState(udid)?.capabilities ?? {});
  const removed = previousStartup.filter((path) => !desired.includes(path));
  if (removed.length === 0) return;
  try {
    const current = await readInsert(udid);
    const next = nextStartupInsert(current, removed);
    await simctl(
      next
        ? ["spawn", udid, "launchctl", "setenv", INSERT, next]
        : ["spawn", udid, "launchctl", "unsetenv", INSERT],
      15_000,
    );
    writeManagedStartupDylibs(udid, desired);
  } catch (error) {
    if (isDeviceNotBooted(error)) {
      writeManagedStartupDylibs(udid, desired);
      return;
    }
    throw error;
  }
}

/** Arm the loader and republish the recorded capabilities; rejects if publication fails. */
export async function rearmCapabilityLoader(udid: string): Promise<void> {
  const dylib = capabilityLoaderPath(udid);
  if (!existsSync(dylib)) {
    throw new Error(
      `Capability loader not found at ${dylib}, so capabilities on ${udid} cannot be restored. ` +
        "Rebuild serve-sim's native artifacts and try again.",
    );
  }
  await withLaunchStateLock(udid, async () => {
    const previous = readLaunchState(udid) ?? { launchArgs: [], capabilities: {} };
    if (previous.capabilities.egressGuard?.resident) assertEgressSessionOwner(udid);
    armedHere.add(udid);
    await publishLaunchState(udid, {
      ...previous,
      sessionPids: [...new Set([...(previous.sessionPids ?? []), process.pid])],
      sessionLoaderAbis: withArmedLoaderAbi(previous.sessionLoaderAbis, udid),
    });
  });
}

/** Ordinary startup is best-effort; a resident boot requires successful rearming. */
export async function armCapabilityLoader(udid: string): Promise<void> {
  assertResidentMetadataPresent(udid);
  if (readLaunchState(udid)?.capabilities.egressGuard?.resident) {
    await rearmCapabilityLoader(udid);
    return;
  }
  if (!existsSync(capabilityLoaderPath(udid))) return;
  try {
    await rearmCapabilityLoader(udid);
  } catch (error) {
    console.error(
      `Could not arm the capability loader on ${udid}: ` +
        `${error instanceof Error ? error.message : String(error)}. Another serve-sim may hold ` +
        `the device lock, or the state directory may not be writable. Enabling a capability arms ` +
        `it again, so retry after stopping other serve-sim processes on this device.`,
    );
  }
}

// @ref LLP 0007.000#enrollment-and-policy — later helpers still need the resident startup record after session release
function retainResidentEnrollment(udid: string): boolean {
  const state = readLaunchState(udid);
  if (Object.values(state?.capabilities ?? {}).some((capability) => capability.resident)) {
    commitCapabilityConfig(udid, renderCapabilityConfig(state!));
    return true;
  }
  assertResidentMetadataPresent(udid);
  return false;
}

// @ref LLP 0011#failure-and-teardown — withdraw the config first, so a failed launchctl cleanup leaves the loader nothing to load
function withdrawCapabilityConfig(udid: string): void {
  try {
    if (existsSync(capabilityConfigPath(udid))) commitCapabilityConfig(udid, "");
  } catch (error) {
    // The launchctl cleanup still runs: it removes the loader whether or not the config is empty.
    console.error(
      `Could not empty the capability config of ${udid} before removing the loader ` +
        `(${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

export function removeCapabilityLoaderSync(udid: string): void {
  if (retainResidentEnrollment(udid)) return;
  withdrawCapabilityConfig(udid);
  try {
    simctlSync(["spawn", udid, "launchctl", "unsetenv", CONFIG_VAR], 15_000);
    const current = simctlSync(["spawn", udid, "launchctl", "getenv", INSERT], 15_000);
    const rest = withoutOurs(current, managedStartupDylibs(udid)).join(":");
    const clear =
      rest === ""
        ? ["spawn", udid, "launchctl", "unsetenv", INSERT]
        : ["spawn", udid, "launchctl", "setenv", INSERT, rest];
    simctlSync(clear, LOADER_SPAWN_TIMEOUT_MS);
    writeManagedStartupDylibs(udid, []);
    try {
      unlinkSync(capabilityConfigPath(udid));
    } catch {}
  } catch (error) {
    console.error(
      `Could not disarm the capability loader on ${udid}; it is still inserted into every ` +
        `app that simulator starts. Clear it with: xcrun simctl spawn ${udid} launchctl unsetenv ` +
        `DYLD_INSERT_LIBRARIES (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  armedHere.delete(udid);
}

/** False means the best-effort insert check failed; callers can report it without stopping startup. */
export async function disarmStaleCapabilityLoader(udid: string): Promise<boolean> {
  let current: string;
  try {
    current = await simctl(["spawn", udid, "launchctl", "getenv", INSERT], 15_000);
  } catch (error) {
    console.error(
      `Could not read the current insert on ${udid}, so a stale capability loader from an earlier ` +
        `session cannot be cleaned up. Capabilities may not load until it is.`,
      error,
    );
    return false;
  }
  const entries = current.split(":");
  const caller = new Set(additionalDylibs());
  const ours = entries.find((path) => isCapabilityLoaderPath(path) && !caller.has(path));
  if (ours && !existsSync(ours)) {
    await withLaunchStateLock(udid, async () => {
      const missing = (await readInsert(udid))
        .split(":")
        .find((path) => isCapabilityLoaderPath(path) && !caller.has(path) && !existsSync(path));
      if (!missing) return;
      const state = readLaunchState(udid);
      assertResidentMetadataPresent(udid);
      // @ref LLP 0007#resident-startup-scope — a guard without its loader cannot enroll later processes
      if (Object.values(state?.capabilities ?? {}).some((capability) => capability.resident))
        throw new Error(
          `Cannot clean up missing resident capability loader ${missing} on ${udid}; ` +
            `preserve enrollment and its boot assets until that Simulator boot is confirmed dead.`,
        );
      await removeCapabilityLoader(udid);
    });
    return true;
  }
  if (!ours && !managedStartupDylibs(udid).some((path) => entries.includes(path))) return true;
  // A session that died without a clean teardown (launchctl refused while it exited) leaves its
  // loader and startup images inserted. With no live owner recorded for the device, clear them.
  // Decided under the device lock: a session that is arming holds it from its insert until its
  // state is written, so it is never mistaken for an abandoned one.
  await withLaunchStateLock(udid, async () => {
    const inserted = (await readInsert(udid)).split(":");
    const ourInserts =
      inserted.some((path) => isCapabilityLoaderPath(path) && !caller.has(path)) ||
      managedStartupDylibs(udid).some((path) => inserted.includes(path));
    if (!ourInserts) return;
    const state = readLaunchState(udid);
    const liveOwner =
      !!state &&
      (Object.keys(state.capabilities).length > 0 || (state.sessionPids?.length ?? 0) > 0);
    if (!liveOwner) await removeCapabilityLoader(udid);
  });
  return true;
}

export async function removeCapabilityLoader(
  udid: string,
  { requireConfigUnset = false }: { requireConfigUnset?: boolean } = {},
): Promise<void> {
  if (retainResidentEnrollment(udid)) return;
  withdrawCapabilityConfig(udid);
  let configUnsetError: unknown;
  try {
    await simctl(["spawn", udid, "launchctl", "unsetenv", CONFIG_VAR], 15_000);
  } catch (error) {
    configUnsetError = error;
  }
  const rest = withoutOurs(await readInsert(udid), managedStartupDylibs(udid)).join(":");
  const clear =
    rest === ""
      ? ["spawn", udid, "launchctl", "unsetenv", INSERT]
      : ["spawn", udid, "launchctl", "setenv", INSERT, rest];
  await simctl(clear, LOADER_SPAWN_TIMEOUT_MS);
  writeManagedStartupDylibs(udid, []);
  try {
    unlinkSync(capabilityConfigPath(udid));
  } catch {}
  // Only session shutdown treats a stale config variable as fatal. A standalone disable must retire its
  // helper and clear the record once the insert is gone.
  if (requireConfigUnset && configUnsetError !== undefined) throw configUnsetError;
  armedHere.delete(udid);
}

/** Keep publication, the host launch and its rollback in one device transaction. */
// @ref LLP 0007#dependency-direction — host launch and URL delivery retain one publication lock.
export async function withAppLaunchState(
  udid: string,
  {
    bundleId,
    launchArgs,
    residentBoot,
  }: {
    bundleId: string;
    launchArgs: string[];
    residentBoot?: SimulatorBootIdentity;
  },
  launch: (verifyBoot?: () => Promise<unknown>) => Promise<void>,
  afterLaunch?: (verifyBoot?: () => Promise<unknown>) => Promise<void>,
): Promise<void> {
  await withLaunchStateLock(udid, async () => {
    const previous = readLaunchState(udid);
    const verifyBoot = residentBootVerifier(udid, previous, residentBoot);
    const state: LaunchState = {
      ...previous,
      bundleId,
      launchArgs,
      capabilities: previous?.capabilities ?? {},
    };
    let previousConfig: string | undefined;
    try {
      previousConfig = readFileSync(capabilityConfigPath(udid), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const hasCapabilities = Object.keys(state.capabilities).length > 0;
    const prepared = hasCapabilities ? await prepareCapabilityLaunch(udid, state) : undefined;
    const previousEnvironment = hasCapabilities
      ? await snapshotCapabilityLaunch(udid, verifyBoot)
      : undefined;
    const wasArmed = armedHere.has(udid);
    if (!hasCapabilities && verifyBoot) await verifyBoot();
    try {
      if (prepared)
        await timeStartup(
          "app.launch.capabilities",
          () => publishPreparedCapabilityLaunch(udid, prepared, previousEnvironment, verifyBoot),
          udid,
        );
      else {
        commitCapabilityConfig(udid, renderCapabilityConfig(state));
        writeLaunchState(udid, state);
      }
      // @ref LLP 0003#launching-an-installed-app — set up before the app stops; a failed launch restores the previous state
      if (hasCapabilities && verifyBoot) await verifyBoot();
      await launch(verifyBoot);
    } catch (error) {
      try {
        if (previous) writeLaunchState(udid, previous);
        else clearLaunchState(udid);
        if (previousEnvironment) {
          await restoreCapabilityLaunch(
            udid,
            previousEnvironment,
            prepared?.startupDylibs ?? [],
            verifyBoot,
          );
          if (!wasArmed) armedHere.delete(udid);
        } else if (previousConfig === undefined)
          rmSync(capabilityConfigPath(udid), { force: true });
        else commitCapabilityConfig(udid, previousConfig);
      } catch (rollbackError) {
        throw new CapabilityRollbackError(
          [error, rollbackError],
          "Could not restore the previous app launch state.",
        );
      }
      throw error;
    }
    // URL delivery stays in the device lock, after launch succeeds and outside its rollback catch.
    await afterLaunch?.(verifyBoot);
  });
}

type ConfigureOptions = {
  bundleId?: string | null;
  options?: Record<string, string>;
  enabled: boolean;
} & EnableOptions;

export async function setCapabilityEnabled(
  udid: string,
  name: string,
  options: ConfigureOptions,
): Promise<void> {
  await configureCapability(udid, capabilityDefinition(name), options);
}

function hasForeignCapabilityOwner(
  udid: string,
  definition: CapabilityDefinition,
  ownerPid: number | null,
): boolean {
  if (!definition.exclusive) return false;
  const existing = readLaunchState(udid)?.capabilities[definition.name];
  if (!existing) return false;
  return ownerPid === null ? existing.ownerPids.length > 0 : !existing.ownerPids.includes(ownerPid);
}

function assertCapabilityOwner(
  udid: string,
  definition: CapabilityDefinition,
  ownerPid: number | null,
): void {
  if (hasForeignCapabilityOwner(udid, definition, ownerPid)) {
    throw new Error(
      `Capability ${definition.name} on ${udid} belongs to another session. ` +
        "Stop that session before enabling it here.",
    );
  }
}

async function configureCapabilityUnlocked(
  udid: string,
  definition: CapabilityDefinition,
  {
    bundleId = null,
    options = {},
    enabled,
    relaunch = true,
    ownerPid = process.pid,
  }: ConfigureOptions,
): Promise<void> {
  const context: CapabilityContext = { udid, bundleId, options, enabled };
  if (!enabled) {
    if (!hasForeignCapabilityOwner(udid, definition, ownerPid)) {
      await disableCapabilityUnlocked(udid, bundleId, definition.name, { relaunch: false });
    }
    await definition.setEnabled(context);
    return;
  }
  assertCapabilityOwner(udid, definition, ownerPid);
  const preparation = await prepareCapability(definition, context);
  if (!preparation) {
    throw new Error(
      `Capability ${definition.name} declined to start on ${udid}. Check its configuration and retry.`,
    );
  }
  await publishPreparations(udid, bundleId, [preparation], ownerPid);
  if (relaunch) {
    const state = readLaunchState(udid);
    if (state) await relaunchTarget(udid, bundleId, state);
  }
}

export async function configureCapability(
  udid: string,
  definition: CapabilityDefinition,
  options: ConfigureOptions,
): Promise<void> {
  await withLaunchStateLock(udid, () => configureCapabilityUnlocked(udid, definition, options));
}

/**
 * For a command that runs beside the session that owns the device: records the capability under
 * that session (LLP 0007), so its teardown removes it. `sessionOwner` runs under the device lock,
 * so a session that has already released the device is never named. Returns false, and changes
 * nothing, when no live session owns the device. When enabling, a record that session already
 * holds is left as it is if `keep` accepts it; `keep` runs under the device lock.
 */
export async function configureSessionCapability(
  udid: string,
  definition: CapabilityDefinition,
  options: Omit<ConfigureOptions, "ownerPid">,
  sessionOwner: (udid: string) => number | null,
  keep?: (recorded: RecordedCapability) => boolean | Promise<boolean>,
): Promise<boolean> {
  return withLaunchStateLock(udid, async () => {
    const ownerPid = sessionOwner(udid);
    if (ownerPid === null) return false;
    const recorded = readLaunchState(udid)?.capabilities[definition.name];
    if (options.enabled && recorded?.ownerPids.includes(ownerPid) && (await keep?.(recorded)))
      return true;
    await configureCapabilityUnlocked(udid, definition, { ...options, ownerPid });
    return true;
  });
}

async function publishPreparations(
  udid: string,
  bundleId: string | null,
  preparations: CapabilityPreparation[],
  ownerPid: number | null = process.pid,
  armSession = false,
): Promise<void> {
  const previous = readLaunchState(udid);
  try {
    const capabilities = preparations.map(({ capability }) => capability);
    await enableCapabilitiesUnlocked(
      udid,
      bundleId,
      capabilities,
      { relaunch: false, ownerPid },
      armSession,
    );
  } catch (error) {
    const observerErrors = notifyPreparationFailure(preparations, error);
    if (error instanceof CapabilityRollbackError) {
      if (observerErrors.length > 0) {
        throw new CapabilityRollbackError([error, ...observerErrors], error.message);
      }
      throw error;
    }
    await rollbackPreparations(udid, preparations, error, observerErrors);
    throw error;
  }
  try {
    for (const { resources } of preparations) resources.committed?.();
  } catch (error) {
    const observerErrors = notifyPreparationFailure(preparations, error);
    try {
      if (previous) {
        await publishLaunchState(udid, previous);
      } else {
        // Nothing was armed before this publication. Publishing an empty state would still insert
        // the loader, with no session recorded as its owner, so take the loader out instead.
        await removeCapabilityLoader(udid);
        clearLaunchState(udid);
      }
    } catch (withdrawError) {
      throw new CapabilityRollbackError(
        [error, withdrawError, ...observerErrors],
        `Could not withdraw a failed capability on ${udid}; its resources were kept. Retry cleanup before launching apps.`,
      );
    }
    await rollbackPreparations(udid, preparations, error, observerErrors);
    throw error;
  }
}

export async function applyDefaultCapabilities(
  udid: string,
  bundleId: string | null,
  overrides: CapabilityOverrides = {},
  // `only` limits the defaults to the named capabilities. A device that this session starts
  // again uses it to arm what a restart needs, without the capabilities that arm once per session.
  { armSession = false, only }: { armSession?: boolean; only?: readonly string[] } = {},
): Promise<string[]> {
  return withLaunchStateLock(udid, async () => {
    const preparations: CapabilityPreparation[] = [];
    const definitions = capabilitiesToApply(overrides).filter(
      (definition) => !only || only.includes(definition.name),
    );
    for (const definition of definitions) {
      try {
        assertCapabilityOwner(udid, definition, process.pid);
        const prepared = await prepareCapability(definition, {
          udid,
          bundleId,
          options: {},
          enabled: true,
        });
        if (prepared) preparations.push(prepared);
      } catch (error) {
        console.error(
          `Capability ${definition.name} could not be prepared: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    await publishPreparations(udid, bundleId, preparations, process.pid, armSession);
    const applied = preparations.map(({ capability }) => capability.name);
    for (const name of overrides.enable ?? []) {
      if (only && !only.includes(name)) continue;
      if (!applied.includes(name))
        console.error(`Capability ${name} was requested but did not apply on ${udid}.`);
    }
    return applied;
  });
}

export function isCapabilityEnabled(udid: string, name: string): boolean {
  const state = readLaunchState(udid);
  return state !== null && name in state.capabilities;
}

export function listCapabilities(udid: string): string[] {
  const state = readLaunchState(udid);
  if (!state) return [];
  return Object.values(state.capabilities)
    .map((capability) => capability.name)
    .sort();
}

/**
 * `relaunch: false` records the capability for a caller that launches it itself.
 * `ownerPid: null` records one that outlives the command enabling it.
 */
export type EnableOptions = { relaunch?: boolean; ownerPid?: number | null };

export async function enableCapabilities(
  udid: string,
  bundleId: string | null,
  capabilities: Capability[],
  options: EnableOptions = {},
): Promise<void> {
  await withLaunchStateLock(udid, () =>
    enableCapabilitiesUnlocked(udid, bundleId, capabilities, options),
  );
}

// A second session joins the owners. An empty list, from a one-shot enable, stays empty.
// A one-shot enable of a capability that sessions own keeps their ownership, so it ends with them.
function ownersFor(previous: RecordedCapability | undefined, ownerPid: number | null): number[] {
  if (ownerPid === null) return previous?.ownerPids ?? [];
  if (!previous) return [ownerPid];
  if (previous.ownerPids.length === 0) return [];
  return previous.ownerPids.includes(ownerPid)
    ? previous.ownerPids
    : [...previous.ownerPids, ownerPid];
}

async function enableCapabilitiesUnlocked(
  udid: string,
  bundleId: string | null,
  capabilities: Capability[],
  { relaunch = true, ownerPid = process.pid }: EnableOptions = {},
  armSession = false,
): Promise<void> {
  if (capabilities.length === 0 && !armSession) return;
  const previous = readLaunchState(udid);
  if (armSession && previous?.capabilities.egressGuard?.resident) assertEgressSessionOwner(udid);
  assertResidentMetadataPresent(udid);
  if (capabilities.some((capability) => capability.scope === "allProcesses")) {
    throw new Error(
      "Resident all-process capabilities require preboot preparation; they cannot be enabled through a running Simulator's launchctl.",
    );
  }
  assertCapabilityLoaderBuilt(udid);

  for (const capability of capabilities) {
    if (previous?.capabilities[capability.name]?.resident) {
      throw new Error(`Resident ${capability.name} requires a policy update, not re-enrollment.`);
    }
  }
  const added = Object.fromEntries(
    capabilities.map((capability) => [
      capability.name,
      {
        ...capability,
        bundleId,
        ownerPids: ownersFor(previous?.capabilities[capability.name], ownerPid),
      },
    ]),
  );
  const state: LaunchState = {
    ...(previous ?? { launchArgs: [], capabilities: {} }),
    capabilities: { ...previous?.capabilities, ...added },
    ...(ownerPid === process.pid || armSession
      ? { sessionLoaderAbis: withArmedLoaderAbi(previous?.sessionLoaderAbis, udid) }
      : {}),
    ...(armSession
      ? {
          sessionPids: [...new Set([...(previous?.sessionPids ?? []), process.pid])],
        }
      : {}),
  };
  if (armSession) armedHere.add(udid);
  await publishLaunchState(udid, state, undefined, capabilities);
  if (relaunch) await relaunchTarget(udid, bundleId, state);
}

/**
 * Stops a capability's host resources. While a session owns the capability, apps keep loading it;
 * without one, it is disabled. Returns whether a session kept it.
 */
// @ref LLP 0020#disable-stops-the-feed — a phone's camera stays present; only its feed stops.
export async function stopCapabilityFeed(
  udid: string,
  definition: CapabilityDefinition,
): Promise<boolean> {
  return withLaunchStateLock(udid, async () => {
    const kept = (readLaunchState(udid)?.capabilities[definition.name]?.ownerPids.length ?? 0) > 0;
    if (!kept) await disableCapabilityUnlocked(udid, null, definition.name, { relaunch: false });
    await definition.setEnabled({ udid, bundleId: null, options: {}, enabled: false });
    return kept;
  });
}

export async function disableCapability(
  udid: string,
  bundleId: string | null,
  name: string,
  options: EnableOptions = {},
): Promise<void> {
  await withLaunchStateLock(udid, () => disableCapabilityUnlocked(udid, bundleId, name, options));
}

/** Release one session's share without withdrawing capabilities that other sessions still own. */
export async function releaseCapabilityOwnership(
  udid: string,
  name: string,
  ownerPid: number,
): Promise<void> {
  await withLaunchStateLock(udid, async () => {
    const state = readLaunchState(udid, ownerPid);
    const capability = state?.capabilities[name];
    if (!state || !capability?.ownerPids.includes(ownerPid)) return;
    const owners = capability.ownerPids.filter((pid) => pid !== ownerPid);
    if (owners.length === 0) {
      await disableCapabilityUnlocked(udid, null, name, { relaunch: false });
    } else {
      // Only ownership changed; the config and the running app's reader stay in place.
      writeLaunchState(udid, {
        ...state,
        capabilities: { ...state.capabilities, [name]: { ...capability, ownerPids: owners } },
      });
    }
  });
}

// launchctl values end with the boot, so a device that is off only needs its saved state.
async function withdrawLaunchState(udid: string, state: LaunchState): Promise<boolean> {
  try {
    await publishLaunchState(udid, state);
    return true;
  } catch (error) {
    if (!isDeviceNotBooted(error)) throw error;
    writeLaunchState(udid, state);
    return false;
  }
}

async function disableCapabilityUnlocked(
  udid: string,
  bundleId: string | null,
  name: string,
  { relaunch = true }: EnableOptions = {},
): Promise<void> {
  const previous = readLaunchState(udid);
  if (previous?.capabilities[name]?.resident) {
    throw new Error(
      `Resident ${name} requires a policy update; its startup record must remain enrolled.`,
    );
  }
  const removed = !!previous && name in previous.capabilities;
  const rest = Object.fromEntries(
    Object.entries(previous?.capabilities ?? {}).filter(([key]) => key !== name),
  );
  const state: LaunchState = { ...(previous ?? { launchArgs: [] }), capabilities: rest };
  // A launch-only record (no capability, nothing armed) is not ours to clear: a no-op disable keeps it.
  const armed =
    removed || existsSync(capabilityConfigPath(udid)) || managedStartupDylibs(udid).length > 0;
  let booted: boolean;
  if (
    previous &&
    armed &&
    Object.keys(rest).length === 0 &&
    !state.sessionPids?.length &&
    state.exclusivePid === undefined
  ) {
    // A one-shot enable armed the loader with no session to take it out again.
    booted = await removeCapabilityLoader(udid).then(
      () => true,
      (error: unknown) => {
        if (!isDeviceNotBooted(error)) throw error;
        return false;
      },
    );
    clearLaunchState(udid);
  } else if (removed || managedStartupDylibs(udid).length > 0) {
    booted = await withdrawLaunchState(udid, state);
  } else {
    return;
  }
  if (relaunch && removed && booted) await relaunchTarget(udid, bundleId, state);
}

/** The loader config launchd hands to apps it starts; empty when it hands none. */
export async function launchdCapabilityConfig(
  udid: string,
  read: (args: string[]) => Promise<string> = simctl,
): Promise<string> {
  // @ref LLP 0011#additional-boot-dylibs — Boot inheritance can survive an empty launchctl environment.
  return (
    (await read(["spawn", udid, "launchctl", "getenv", CONFIG_VAR])).trim() ||
    (await read(["getenv", udid, CONFIG_VAR]).catch(() => "")).trim()
  );
}

export async function isCapabilityArmed(
  udid: string,
  name: string,
  expectedEnv: Record<string, string> = {},
  read: (args: string[]) => Promise<string> = simctl,
): Promise<boolean> {
  const capability = readLaunchState(udid)?.capabilities[name];
  if (
    !capability ||
    Object.entries(expectedEnv).some(([key, value]) => capability.env?.[key] !== value)
  ) {
    return false;
  }
  const configPath = capabilityConfigPath(udid);
  if ((await launchdCapabilityConfig(udid, read)) !== configPath) return false;
  let config: string;
  try {
    config = readFileSync(configPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const lines = renderCapabilityConfig({ launchArgs: [], capabilities: { [name]: capability } })
    .trimEnd()
    .split("\n");
  const configuredLines = new Set(config.split("\n"));
  if (!lines.every((line) => configuredLines.has(line))) return false;
  const insertEnv =
    (await read(["spawn", udid, "launchctl", "getenv", INSERT])) ||
    (await read(["getenv", udid, INSERT]).catch(() => ""));
  const inserts = insertEnv.split(":");
  const needsStartupInsert =
    capability.loadPhase === "startup" || capability.loadPhase === "startupAndDeferred";
  return (
    inserts.includes(capabilityLoaderPath(udid)) &&
    (!needsStartupInsert || inserts.includes(capability.dylib))
  );
}

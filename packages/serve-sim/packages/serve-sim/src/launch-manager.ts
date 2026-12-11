import { existsSync, readFileSync, rmSync, unlinkSync } from "fs";
import { basename, isAbsolute } from "path";
import { createKeychainMailbox } from "./native";
import {
  capabilitiesToApply,
  capabilityDefinition,
  type CapabilityContext,
  type CapabilityDefinition,
  type CapabilityOverrides,
} from "./capabilities";
import {
  prepareCapability,
  notifyPreparationFailure,
  rollbackPreparations,
  type CapabilityPreparation,
} from "./capability-resources";
import {
  capabilityConfigPath,
  capabilityLoaderPath,
  managedStartupDylibs,
  writeManagedStartupDylibs,
  commitCapabilityConfig,
  renderCapabilityConfig,
} from "./capability-config";
import {
  type Capability,
  type RecordedCapability,
  type LaunchState,
  readLaunchState,
  clearLaunchState,
  writeLaunchState,
  ownerIsGone,
  assertDeviceOwnership,
} from "./launch-state";
import {
  withLaunchStateLock,
  withLaunchStateLockSync,
  waitForLaunchUpdates,
  LOCK_POLL_MS,
} from "./launch-state-lock";
import { isDeviceNotBooted, shutdownDevice, getDeviceState } from "./device";
import { simctl, simctlSync } from "./simctl";
import { timeStartup } from "./startup-timing";
import { additionalDylibs } from "./additional-dylibs";

export {
  type Capability,
  type RecordedCapability,
  readLaunchState,
  clearLaunchState,
} from "./launch-state";
export {
  MAX_CONFIG_BYTES,
  formatCapabilityConfig,
  renderCapabilityConfig,
  capabilityConfigPath,
  capabilityLoaderDir,
  capabilityLoaderPath,
} from "./capability-config";
export { waitForLaunchUpdates } from "./launch-state-lock";

const CAPABILITY_LOADER_NAME = "libServeSimCapabilityLoader.dylib";
const INSERT = "DYLD_INSERT_LIBRARIES";
const CONFIG_VAR = "SERVE_SIM_CAPABILITIES_CONFIG";
const TERMINATE_TIMEOUT_MS = 15_000;
// @ref LLP 0011#boot-is-a-readiness-barrier — a just-booted iOS 27 simulator can take more than 15 s per spawn.
const LAUNCHCTL_TIMEOUT_MS = 30_000;

// @ref LLP 0020#running-and-closed-apps — only unlink exact, still-unclaimed requests.
function withdrawQueuedRequests(record: RecordedCapability) {
  if (!Array.isArray(record.queuedRequests)) return;
  for (const item of record.queuedRequests) {
    try {
      createKeychainMailbox(item.container).withdrawSync(item.name);
    } catch {
      console.warn(
        "Could not withdraw a queued Keychain request. It may still apply before expiry.",
      );
    }
  }
}

function releaseLaunchStateUnlocked(
  udid: string,
  ownerPid: number,
  onRelease?: (capability: RecordedCapability) => void,
): boolean {
  const previous = readLaunchState(udid, ownerPid);
  if (!previous) return false;
  const kept = Object.fromEntries(
    Object.entries(previous.capabilities).filter(([, record]) => record.ownerPid !== ownerPid),
  );
  const sessionPids = previous.sessionPids?.filter((pid) => pid !== ownerPid);
  const exclusivePid = previous.exclusivePid;
  if (exclusivePid === ownerPid || (exclusivePid !== undefined && ownerIsGone(exclusivePid)))
    delete previous.exclusivePid;
  for (const record of Object.values(previous.capabilities)) {
    if (record.ownerPid === ownerPid) {
      withdrawQueuedRequests(record);
      onRelease?.(record);
    }
  }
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
    const previous = readLaunchState(udid) ?? { launchArgs: [], capabilities: {} };
    writeLaunchState(udid, {
      ...previous,
      exclusivePid: process.pid,
      sessionPids: [...new Set([...(previous.sessionPids ?? []), process.pid])],
    });
    armedHere.add(udid);
  });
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
    } else if (!othersRemain) removeCapabilityLoaderSync(udid);
    else removeReleasedStartupSync(udid, previousStartup);
    armedHere.delete(udid);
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
): Promise<void> {
  const desired = startupDylibs(capabilities);
  // Read the insert fresh: another tool may have changed it since any earlier snapshot.
  const insert = await readInsert(udid, LAUNCHCTL_TIMEOUT_MS);
  const retained = withoutOurs(insert, previousStartup);
  const next = [...new Set([...retained, dylib, ...desired, ...additionalDylibs()])].join(":");
  writeManagedStartupDylibs(udid, [...previousStartup, ...desired]);
  // Each launchctl call costs a simctl spawn, so skip values that are already set.
  if (configPath !== capabilityConfigPath(udid)) {
    await simctl(
      ["spawn", udid, "launchctl", "setenv", CONFIG_VAR, capabilityConfigPath(udid)],
      LAUNCHCTL_TIMEOUT_MS,
    );
  }
  if (insert !== next)
    await simctl(["spawn", udid, "launchctl", "setenv", INSERT, next], LAUNCHCTL_TIMEOUT_MS);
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

async function snapshotCapabilityLaunch(udid: string): Promise<CapabilityLaunchSnapshot> {
  let config: string | null = null;
  try {
    config = readFileSync(capabilityConfigPath(udid), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const startupDylibs = managedStartupDylibs(udid);
  const insert = await readInsert(udid, LAUNCHCTL_TIMEOUT_MS);
  const configPath = (
    await simctl(["spawn", udid, "launchctl", "getenv", CONFIG_VAR], LAUNCHCTL_TIMEOUT_MS)
  ).trim();
  return { config, configPath, insert, startupDylibs };
}

async function restoreLaunchEnvironment(udid: string, name: string, value: string): Promise<void> {
  const update = value ? ["setenv", name, value] : ["unsetenv", name];
  await simctl(["spawn", udid, "launchctl", ...update], LAUNCHCTL_TIMEOUT_MS);
}

async function restoreCapabilityLaunch(
  udid: string,
  previous: CapabilityLaunchSnapshot,
  attemptedStartupDylibs: string[],
): Promise<void> {
  writeManagedStartupDylibs(udid, [...previous.startupDylibs, ...attemptedStartupDylibs]);
  if (previous.config === null) {
    // A first commit that failed may never have written the file; restoring "no config" is done then.
    rmSync(capabilityConfigPath(udid), { force: true });
  } else {
    commitCapabilityConfig(udid, previous.config);
  }
  await restoreLaunchEnvironment(udid, CONFIG_VAR, previous.configPath);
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

async function publishLaunchState(
  udid: string,
  state: LaunchState,
  snapshot?: CapabilityLaunchSnapshot,
): Promise<void> {
  const config = renderCapabilityConfig(state);
  const desiredStartupDylibs = startupDylibs(state.capabilities);
  validateStartupDylibs(desiredStartupDylibs);
  const previous = snapshot ?? (await snapshotCapabilityLaunch(udid));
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
      capabilityLoaderPath(),
      state.capabilities,
      previous.startupDylibs,
      previous.configPath,
    );
    if (config !== withdrawnOnly) commitCapabilityConfig(udid, config);
    writeLaunchState(udid, state);
  } catch (error) {
    try {
      await restoreCapabilityLaunch(udid, previous, desiredStartupDylibs);
    } catch (rollbackError) {
      throw new CapabilityRollbackError(
        [error, rollbackError],
        `Could not restore capability launch state on ${udid}. Retry cleanup before launching apps.`,
      );
    }
    throw error;
  }
}

function removeReleasedStartupSync(udid: string, previousStartup: string[]): void {
  const desired = startupDylibs(readLaunchState(udid)?.capabilities ?? {});
  const removed = previousStartup.filter((path) => !desired.includes(path));
  if (removed.length === 0) return;
  const current = simctlSync(["spawn", udid, "launchctl", "getenv", INSERT], LAUNCHCTL_TIMEOUT_MS);
  const caller = new Set(additionalDylibs());
  const next = current
    .split(":")
    .filter((path) => caller.has(path) || !removed.includes(path))
    .join(":");
  simctlSync(
    next
      ? ["spawn", udid, "launchctl", "setenv", INSERT, next]
      : ["spawn", udid, "launchctl", "unsetenv", INSERT],
    15_000,
  );
  writeManagedStartupDylibs(udid, desired);
}

/** Arm the loader and republish the recorded capabilities; rejects if publication fails. */
export async function rearmCapabilityLoader(udid: string): Promise<void> {
  const dylib = capabilityLoaderPath();
  if (!existsSync(dylib)) {
    throw new Error(
      `Capability loader not found at ${dylib}, so capabilities on ${udid} cannot be restored. ` +
        "Rebuild serve-sim's native artifacts and try again.",
    );
  }
  armedHere.add(udid);
  await withLaunchStateLock(udid, async () => {
    const previous = readLaunchState(udid) ?? { launchArgs: [], capabilities: {} };
    await publishLaunchState(udid, {
      ...previous,
      sessionPids: [...new Set([...(previous.sessionPids ?? []), process.pid])],
    });
  });
}

/** Best-effort rearmCapabilityLoader for startup: a missing loader is skipped, a failure logged. */
export async function armCapabilityLoader(udid: string): Promise<void> {
  if (!existsSync(capabilityLoaderPath())) return;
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

export function removeCapabilityLoaderSync(udid: string): void {
  try {
    simctlSync(["spawn", udid, "launchctl", "unsetenv", CONFIG_VAR], 15_000);
    const current = simctlSync(
      ["spawn", udid, "launchctl", "getenv", INSERT],
      LAUNCHCTL_TIMEOUT_MS,
    );
    const rest = withoutOurs(current, managedStartupDylibs(udid)).join(":");
    const clear =
      rest === ""
        ? ["spawn", udid, "launchctl", "unsetenv", INSERT]
        : ["spawn", udid, "launchctl", "setenv", INSERT, rest];
    simctlSync(clear, 15_000);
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
    await removeCapabilityLoader(udid);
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

export async function removeCapabilityLoader(udid: string): Promise<void> {
  await simctl(["spawn", udid, "launchctl", "unsetenv", CONFIG_VAR], 15_000).catch(() => undefined);
  const rest = withoutOurs(await readInsert(udid), managedStartupDylibs(udid)).join(":");
  const clear =
    rest === ""
      ? ["spawn", udid, "launchctl", "unsetenv", INSERT]
      : ["spawn", udid, "launchctl", "setenv", INSERT, rest];
  await simctl(clear, 15_000);
  writeManagedStartupDylibs(udid, []);
  try {
    unlinkSync(capabilityConfigPath(udid));
  } catch {}
  armedHere.delete(udid);
}

export async function launchApp(
  udid: string,
  {
    bundleId,
    launchArgs = [],
    restart = false,
    openUrl,
  }: { bundleId: string; launchArgs?: string[]; restart?: boolean; openUrl?: string },
): Promise<void> {
  await withLaunchStateLock(udid, async () => {
    const previous = readLaunchState(udid);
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
    if (hasCapabilities) validateStartupDylibs(startupDylibs(state.capabilities));
    const previousEnvironment = hasCapabilities ? await snapshotCapabilityLaunch(udid) : undefined;
    const wasArmed = armedHere.has(udid);
    try {
      if (hasCapabilities)
        await timeStartup(
          "app.launch.capabilities",
          () => publishLaunchState(udid, state, previousEnvironment),
          udid,
        );
      else {
        commitCapabilityConfig(udid, renderCapabilityConfig(state));
        writeLaunchState(udid, state);
      }
      // @ref LLP 0003#launching-an-installed-app — set up before the app stops; a failed launch restores the previous state
      if (restart)
        await timeStartup("app.launch.terminate", () => terminateForRelaunch(udid, bundleId), udid);
      await simctl(["launch", udid, bundleId, ...launchArgs]);
    } catch (error) {
      try {
        if (previous) writeLaunchState(udid, previous);
        else clearLaunchState(udid);
        if (previousEnvironment) {
          await restoreCapabilityLaunch(
            udid,
            previousEnvironment,
            startupDylibs(state.capabilities),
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
    // Keep scheme approval and delivery in the same device lock as launch.
    if (openUrl) await openUrlInAppUnlocked(udid, bundleId, openUrl);
  });
}

async function openUrlInAppUnlocked(
  udid: string,
  bundleId: string,
  openUrl: string,
): Promise<void> {
  await preapproveUrlSchemeAsync(udid, bundleId, openUrl);
  await simctl(["openurl", udid, openUrl]);
}

export async function openUrlInApp(udid: string, bundleId: string, openUrl: string): Promise<void> {
  await withLaunchStateLock(udid, () => openUrlInAppUnlocked(udid, bundleId, openUrl));
}

export async function approveUrlScheme(
  udid: string,
  bundleId: string,
  scheme: string,
): Promise<void> {
  await withLaunchStateLock(udid, () => writeUrlSchemeApprovalAsync(udid, bundleId, scheme));
}

export async function stopApp(udid: string, bundleId: string): Promise<void> {
  await withLaunchStateLock(udid, () => simctl(["terminate", udid, bundleId]));
}

type ConfigureOptions = {
  bundleId?: string | null;
  options?: Record<string, string>;
  enabled: boolean;
  /** Keep the preview's loader armed when updating existing launch state. */
  armSession?: boolean;
  /** Share an existing session's setup without replacing or removing its registration. */
  preserveForeignOwner?: boolean;
  /** Report the retained owner before releasing the device lock. */
  onPreservedOwner?: (pid: number) => void;
} & EnableOptions;

/**
 * Unused on `expo` today. Kept because #148, #102, and #53 import it; the
 * first of them to land makes it live. Remove the tag then.
 * @public
 */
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
  return existing !== undefined && existing.ownerPid !== ownerPid;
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

export async function configureCapability(
  udid: string,
  definition: CapabilityDefinition,
  {
    bundleId = null,
    options = {},
    enabled,
    relaunch = true,
    ownerPid = process.pid,
    preserveForeignOwner = false,
    onPreservedOwner,
    armSession = false,
  }: ConfigureOptions,
): Promise<void> {
  const context: CapabilityContext = { udid, bundleId, options, enabled };
  await withLaunchStateLock(udid, async () => {
    if (preserveForeignOwner) {
      const state = readLaunchState(udid);
      const owner = state?.capabilities[definition.name]?.ownerPid;
      if (state && owner != null && owner !== ownerPid) {
        // The original owner keeps its record, including when a reboot cleared launchd.
        if (
          enabled &&
          !(await isCapabilityArmed(udid, definition.name, {}, simctl, {
            preserveForeignLoader: true,
          }))
        ) {
          await publishLaunchState(udid, state);
        }
        onPreservedOwner?.(owner);
        return;
      }
    }
    if (!enabled) {
      if (!hasForeignCapabilityOwner(udid, definition, ownerPid)) {
        await disableCapabilityUnlocked(udid, bundleId, definition.name, {
          relaunch: false,
          armSession,
        });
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
    await publishPreparations(udid, bundleId, [preparation], ownerPid, armSession);
    if (relaunch) {
      const state = readLaunchState(udid);
      if (state) await relaunchTarget(udid, bundleId, state);
    }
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
  let publication;
  try {
    const capabilities = preparations.map(({ capability }) => capability);
    publication = await enableCapabilitiesUnlocked(
      udid,
      bundleId,
      capabilities,
      ownerPid,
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
  // A failed commit above restores the previous owner, including its pending requests.
  publication?.displaced.forEach(withdrawQueuedRequests);
}

export async function applyDefaultCapabilities(
  udid: string,
  bundleId: string | null,
  overrides: CapabilityOverrides = {},
  { armSession = false }: { armSession?: boolean } = {},
): Promise<string[]> {
  return withLaunchStateLock(udid, async () => {
    const preparations: CapabilityPreparation[] = [];
    for (const definition of capabilitiesToApply(overrides)) {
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
  const { relaunch = true, ownerPid = process.pid } = options;
  await withLaunchStateLock(udid, async () => {
    const publication = await enableCapabilitiesUnlocked(udid, bundleId, capabilities, ownerPid);
    if (!publication) return;
    publication.displaced.forEach(withdrawQueuedRequests);
    if (relaunch) await relaunchTarget(udid, bundleId, publication.state);
  });
}

async function enableCapabilitiesUnlocked(
  udid: string,
  bundleId: string | null,
  capabilities: Capability[],
  ownerPid: number | null,
  armSession = false,
): Promise<{ state: LaunchState; displaced: RecordedCapability[] } | undefined> {
  if (capabilities.length === 0 && !armSession) return;
  const dylib = capabilityLoaderPath();
  if (!existsSync(dylib)) {
    throw new Error(
      `Capability loader not built: ${dylib} is missing. Run \`bun run packages/serve-sim/build.ts\` ` +
        `to build the native artifacts, then retry.`,
    );
  }

  const previous = readLaunchState(udid);
  const displaced: RecordedCapability[] = [];
  const added = Object.fromEntries(
    capabilities.map((capability) => {
      const current = previous?.capabilities[capability.name];
      if (current && current.ownerPid !== ownerPid) displaced.push(current);
      const queuedRequests = current?.ownerPid === ownerPid ? current.queuedRequests : undefined;
      return [
        capability.name,
        { ...capability, bundleId, ownerPid, ...(queuedRequests ? { queuedRequests } : {}) },
      ];
    }),
  );
  const state: LaunchState = {
    ...(previous ?? { launchArgs: [], capabilities: {} }),
    capabilities: { ...previous?.capabilities, ...added },
    ...(armSession
      ? { sessionPids: [...new Set([...(previous?.sessionPids ?? []), process.pid])] }
      : {}),
  };
  if (armSession) armedHere.add(udid);
  await publishLaunchState(udid, state);
  return { state, displaced };
}

/** null when the check itself failed, which is not the same as "not running". */
export async function isRunning(udid: string, bundleId: string): Promise<boolean | null> {
  const out = await simctl(["spawn", udid, "launchctl", "list"], 15_000).catch(() => null);
  if (out === null) return null;
  const appLabel = `UIKitApplication:${bundleId}`;
  // The last column is the label, which may have an instance suffix.
  return out.split("\n").some((line) => {
    const label = line.trim().split(/\s+/).at(-1);
    return label === appLabel || label?.startsWith(`${appLabel}[`) === true;
  });
}

async function terminateForRelaunch(udid: string, bundleId: string): Promise<void> {
  let stopError: unknown;
  try {
    await simctl(["terminate", udid, bundleId], TERMINATE_TIMEOUT_MS);
    return;
  } catch (error) {
    stopError = error;
  }
  const running = await isRunning(udid, bundleId);
  if (running === false) return;
  // The cause keeps a timed-out stop recognizable, so app.launch can retry it.
  throw new Error(
    running === null
      ? `Could not stop ${bundleId} on ${udid}, and could not check whether it is still running. ` +
          `Relaunching now would do nothing if it is. Check the simulator and retry.`
      : `Could not stop ${bundleId} on ${udid}, so it cannot be relaunched with its capabilities ` +
          `loaded. simctl terminate did not take effect within ${TERMINATE_TIMEOUT_MS / 1000}s. ` +
          `Stop the app yourself and retry.`,
    { cause: stopError },
  );
}

async function relaunchTarget(
  udid: string,
  bundleId: string | null,
  state: LaunchState,
): Promise<void> {
  const target = bundleId ?? state.bundleId;
  if (!target) return;
  await terminateForRelaunch(udid, target);
  await startTarget(udid, target, state);
}

/** Starts one app, with its recorded launch arguments when it is the session's target. */
async function startTarget(udid: string, bundleId: string, state: LaunchState): Promise<void> {
  const args = bundleId === state.bundleId ? state.launchArgs : [];
  await simctl(["launch", udid, bundleId, ...args]);
}

/** Prepare a new app process while holding the device lock through stop and restart. */
export async function relaunchAppWithPreparation<T>(
  udid: string,
  bundleId: string,
  prepare: () => Promise<T>,
  discardPreparation: (prepared: T) => Promise<void>,
): Promise<T> {
  return await withLaunchStateLock(udid, async () => {
    const state = readLaunchState(udid) ?? { launchArgs: [], capabilities: {} };
    await terminateForRelaunch(udid, bundleId);
    let prepared: T;
    try {
      prepared = await prepare();
    } catch (error) {
      try {
        await startTarget(udid, bundleId, state);
      } catch (restartError) {
        throw new AggregateError(
          [error, restartError],
          `Could not prepare the relaunch or restart ${bundleId}.`,
        );
      }
      throw error;
    }
    try {
      await startTarget(udid, bundleId, state);
    } catch (error) {
      // Remove preparation before another launch can pick it up.
      try {
        await discardPreparation(prepared);
      } catch (discardError) {
        throw new AggregateError(
          [error, discardError],
          `Could not restart ${bundleId} or discard its launch preparation.`,
        );
      }
      throw error;
    }
    return prepared;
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
  { relaunch = true, armSession = false }: EnableOptions & { armSession?: boolean } = {},
): Promise<void> {
  const previous = readLaunchState(udid);
  if (!previous || (!armSession && !(name in previous.capabilities))) {
    if (managedStartupDylibs(udid).length > 0) {
      await withdrawLaunchState(udid, previous ?? { launchArgs: [], capabilities: {} });
    }
    return;
  }
  const rest = Object.fromEntries(
    Object.entries(previous.capabilities).filter(([key]) => key !== name),
  );
  // @ref LLP 0003#capability-actions — withdraw and keep the loader in the same publication.
  if (armSession) {
    const loader = capabilityLoaderPath();
    if (!existsSync(loader)) {
      throw new Error(
        `Capability loader not found at ${loader}. Rebuild serve-sim's native artifacts and try again.`,
      );
    }
  }
  const state: LaunchState = {
    ...previous,
    capabilities: rest,
    ...(armSession
      ? { sessionPids: [...new Set([...(previous.sessionPids ?? []), process.pid])] }
      : {}),
  };
  const booted = await withdrawLaunchState(udid, state);
  const removed = previous.capabilities[name];
  if (removed) withdrawQueuedRequests(removed);
  // The saved session still needs its loader when capture reboots an offline device.
  if (armSession && !booted) armedHere.add(udid);
  if (relaunch && booted) await relaunchTarget(udid, bundleId, state);
}

const URL_SCHEME_APPROVAL_DOMAIN = "com.apple.launchservices.schemeapproval";
const URL_SCHEME_APPROVAL_KEY_PREFIX = "com.apple.CoreSimulator.CoreSimulatorBridge-->";

async function preapproveUrlSchemeAsync(
  udid: string,
  bundleId: string,
  openUrl: string,
): Promise<void> {
  const scheme = new URL(openUrl).protocol.slice(0, -1);
  if (scheme === "http" || scheme === "https") return;
  try {
    await writeUrlSchemeApprovalAsync(udid, bundleId, scheme);
  } catch {
    console.error(
      `Could not pre-approve the ${scheme}: URL scheme for ${bundleId}. Opening the URL anyway; ` +
        `the Simulator may ask you to confirm it.`,
    );
  }
}

async function writeUrlSchemeApprovalAsync(
  udid: string,
  bundleId: string,
  scheme: string,
): Promise<void> {
  await simctl(
    [
      "spawn",
      udid,
      "defaults",
      "write",
      URL_SCHEME_APPROVAL_DOMAIN,
      `${URL_SCHEME_APPROVAL_KEY_PREFIX}${scheme}`,
      "-string",
      bundleId,
    ],
    15_000,
  );
}

export async function isCapabilityArmed(
  udid: string,
  name: string,
  expectedEnv: Record<string, string> = {},
  read: (args: string[]) => Promise<string> = simctl,
  { preserveForeignLoader = false }: { preserveForeignLoader?: boolean } = {},
): Promise<boolean> {
  const capability = readLaunchState(udid)?.capabilities[name];
  if (
    !capability ||
    Object.entries(expectedEnv).some(([key, value]) => capability.env?.[key] !== value)
  ) {
    return false;
  }
  const configPath = capabilityConfigPath(udid);
  // @ref LLP 0011#additional-boot-dylibs — Boot inheritance can survive an empty launchctl environment.
  const configEnv =
    (await read(["spawn", udid, "launchctl", "getenv", CONFIG_VAR])).trim() ||
    (await read(["getenv", udid, CONFIG_VAR]).catch(() => "")).trim();
  if (configEnv !== configPath) return false;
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
  const hasLoader =
    inserts.includes(capabilityLoaderPath()) ||
    (preserveForeignLoader &&
      inserts.some(
        (entry) => isAbsolute(entry) && isCapabilityLoaderPath(entry) && existsSync(entry),
      ));
  return hasLoader && (!needsStartupInsert || inserts.includes(capability.dylib));
}

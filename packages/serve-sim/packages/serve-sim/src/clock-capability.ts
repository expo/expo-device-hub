import {
  closeSync,
  constants,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
} from "fs";
import { basename, join } from "path";
import {
  type CapabilityDefinition,
  MAX_CONFIG_BYTES,
  capabilityLoaderDir,
  capabilityConfigPath,
  capabilityBootSession,
  configureSessionCapability,
  launchdCapabilityConfig,
  readLaunchState,
} from "./capabilities";
import { WALL_CLOCK_LOADER_ABI, capabilityLoaderAbi } from "./capabilities/runtime/config";
import { CLOCK_LOCK_WAIT_MS } from "./clock";
import { capabilityFileDir, deviceSessionPid, writeCapabilityFile } from "./capability-files";
import { withSimulatorSettingLock } from "./simulator-setting-lock";
import { simctl } from "./simctl";
import { UiInputError } from "./ui-input-error";

/** About 200 years either way, as the dylib accepts. */
export const MAX_CLOCK_OFFSET_MS = 6_300_000_000_000;

/** How far the dylib shifts the wall clock, in milliseconds; 0 for the Mac's time. */
export function clockFile(udid: string): string {
  return join(capabilityFileDir("clock", udid), "offset");
}

/** 0 when no offset was ever written, or the file is not one. */
export function readClockOffset(udid: string): number {
  try {
    const offset = Number(readFileSync(clockFile(udid), "utf-8").trim());
    return Number.isSafeInteger(offset) ? offset : 0;
  } catch {
    return 0;
  }
}

export function writeClockOffset(udid: string, offsetMs: number): void {
  writeCapabilityFile(clockFile(udid), String(offsetMs));
}

export function withClockLock<T>(
  udid: string,
  fn: () => Promise<T>,
  waitMs = CLOCK_LOCK_WAIT_MS,
): Promise<T> {
  return withSimulatorSettingLock("clock", udid, waitMs, fn);
}

const CLOCK_IMAGE = "libServeSimClock.dylib";

export function clockDylib(): string {
  return join(capabilityLoaderDir(), CLOCK_IMAGE);
}

export const CLOCK_CAPABILITY = "clock";

// Not registered for `--enable`: it only means something with a time, set through `ui clock`.
const clockCapability = (read: SimctlRead): CapabilityDefinition => ({
  name: CLOCK_CAPABILITY,
  defaultEnabled: false,
  // Apple apps too: Safari and Settings should agree with the app under test.
  scope: "allApps",
  // At exec, so an app's first read of the clock is already shifted; running apps load it later.
  loadPhase: "startupAndDeferred",
  async setEnabled({ udid, enabled }) {
    if (!enabled) return null;
    const dylib = clockDylib();
    if (!existsSync(dylib)) {
      throw new Error(
        `${dylib} is missing, so apps cannot use another time. Run \`bun run build\` in ` +
          `packages/serve-sim to build the native artifacts, then retry.`,
      );
    }
    return {
      dylib,
      bootSession: await capabilityBootSession(udid, read),
      env: { SERVE_SIM_CLOCK_FILE: clockFile(udid) },
    };
  },
});

/**
 * Whether the loader's config names a clock image, the test each loaded image's stillListed()
 * makes for itself: a config that cannot be read, or is too large to read whole, counts as
 * listed. The image of any serve-sim install counts, because the Hub vendors its own and a
 * session that died leaves the one it inserted.
 */
function configListsClock(udid: string): boolean {
  // Read as the dylib reads it: once, without following a link, and only up to a NUL.
  const bytes = Buffer.alloc(MAX_CONFIG_BYTES - 1);
  let size: number;
  try {
    const fd = openSync(capabilityConfigPath(udid), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      size = readSync(fd, bytes, 0, bytes.length, null);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  if (size === bytes.length) return true;
  const nul = bytes.subarray(0, size).indexOf(0);
  const config = bytes.subarray(0, nul < 0 ? size : nul).toString("utf8");
  return config.split("\n").some((line) => {
    const fields = line.split("\t");
    const dylib = fields[0] === "startup" ? fields[2] : fields[1];
    if (!dylib?.startsWith("/")) return false;
    return [dylib, realPath(dylib)].some((path) => path !== null && basename(path) === CLOCK_IMAGE);
  });
}

function realPath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** `(args) => stdout` of `xcrun simctl`; injectable so tests need no simulator. */
export type SimctlRead = (args: string[]) => Promise<string>;

const readSimctl: SimctlRead = (args) => simctl(args, 15_000);

/**
 * Whether apps shift their clock: a session holds the capability for this boot, or the loader's config
 * still names the clock image, as after a session that died without its teardown. Apps follow
 * the offset file until the config drops the image. The config is on the Mac and outlives a
 * reboot or shutdown, which clears launchd's environment, so it counts only while launchd still
 * hands it to apps.
 */
export async function clockCapabilityEnabled(
  udid: string,
  read: SimctlRead = readSimctl,
): Promise<boolean> {
  const recorded = Object.values(readLaunchState(udid)?.capabilities ?? {}).find(
    (record) => record.name === CLOCK_CAPABILITY,
  );
  if (recorded?.bootSession !== undefined) {
    try {
      if (recorded.bootSession !== (await capabilityBootSession(udid, read))) return false;
    } catch {
      return false;
    }
  }
  if (!configListsClock(udid)) return false;
  return launchdHandsConfig(udid, read);
}

/** Whether launchd hands apps this device's loader config; a reboot clears it. */
async function launchdHandsConfig(udid: string, read: SimctlRead): Promise<boolean> {
  try {
    return (await launchdCapabilityConfig(udid, read)) === capabilityConfigPath(udid);
  } catch {
    // Not booted, or launchd cannot be read: no app runs with the config.
    return false;
  }
}

/**
 * Owned by the device's session, like any capability, so it ends with that session. Unlike the
 * time zone, nothing outside the dylib can shift the clock, so a time needs a session. The
 * session is picked under the device lock, so one that has already released the device is
 * never named. A record the session already holds is kept when its image follows this offset
 * file and launchd still hands apps the config: the new offset is enough. Another install's
 * record would otherwise be withdrawn while this one arms, and apps would show the Mac's time
 * until it is back. After a reboot, a new explicit set records the new boot and arms the loader.
 */
export async function setClockCapability(
  udid: string,
  enabled: boolean,
  read: SimctlRead = readSimctl,
): Promise<void> {
  const owned = await configureSessionCapability(
    udid,
    clockCapability(read),
    { enabled, relaunch: false },
    enabled ? compatibleClockSessionPid : deviceSessionPid,
    async (recorded) =>
      recorded.env?.SERVE_SIM_CLOCK_FILE === clockFile(udid) &&
      recorded.bootSession === (await capabilityBootSession(udid, read)) &&
      (await launchdHandsConfig(udid, read)),
  );
  if (owned || !enabled) return;
  throw await noSessionError(udid, read);
}

/**
 * Refuses a time before its offset is written, so apps that still follow the offset file of a
 * session that died never see it. The check under the device lock in setClockCapability stays
 * the authority.
 */
export async function requireClockSession(
  udid: string,
  read: SimctlRead = readSimctl,
): Promise<void> {
  if (compatibleClockSessionPid(udid) === null) throw await noSessionError(udid, read);
}

function compatibleClockSessionPid(udid: string): number | null {
  const owner = deviceSessionPid(udid);
  if (owner === null) return null;
  const state = readLaunchState(udid);
  // This install's ABI, except on a resident egress boot: there, apps load the loader copy pinned
  // at enrollment, whatever install runs their session.
  // @ref LLP 0007#the-wall-clock — a restart cannot replace a pinned loader; a cold start can
  if ((capabilityLoaderAbi(udid) ?? 0) < WALL_CLOCK_LOADER_ABI) {
    throw new UiInputError(
      `Apps on ${udid} load the capability loader that an older install pinned when it enrolled resident egress, and they keep it until the Simulator shuts down. Shut the Simulator down, then cold-start it with --enable egressGuard or --disable egressGuard, so a fresh enrollment pins this install's loader, before setting the clock.`,
    );
  }
  // Every live owner armed the loader its apps may carry, including each co-owner of a record.
  const owners = new Set([
    owner,
    ...(state?.sessionPids ?? []),
    ...Object.values(state?.capabilities ?? {}).flatMap((record) => record.ownerPids),
  ]);
  if ([...owners].some((pid) => (state?.sessionLoaderAbis?.[pid] ?? 0) < WALL_CLOCK_LOADER_ABI)) {
    throw new UiInputError(
      `The session that owns ${udid} uses an older capability loader. Upgrade and restart the owning serve-sim or Hub session, then relaunch its apps before setting the clock.`,
    );
  }
  return owner;
}

async function noSessionError(udid: string, read: SimctlRead): Promise<UiInputError> {
  // Left by a session that died without its teardown: apps keep its time until host.
  const leftover =
    readClockOffset(udid) !== 0 && (await clockCapabilityEnabled(udid, read))
      ? " Apps keep the time an earlier session set until you set the clock to host."
      : "";
  return new UiInputError(
    `Setting the clock of ${udid} needs a serve-sim session that owns the device: run ` +
      "`serve-sim` in the foreground or open the device in the Hub, then retry." +
      leftover,
  );
}

import { existsSync, mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "fs";
import { basename, dirname, join } from "path";
import {
  capabilityLoaderDir,
  configureSessionCapability,
  readLaunchState,
  type CapabilityDefinition,
} from "./capabilities";
import { ensureStateDir, stateDir } from "./state-paths";

const deviceDir = (udid: string) => join(stateDir(), `time-zone-${encodeURIComponent(udid)}`);

/**
 * The dylib watches this file: the loader never reloads a dylib, so the zone cannot travel
 * in the capability config. One directory per device, so other devices' writes do not wake it.
 */
export function timeZoneFile(udid: string): string {
  return join(deviceDir(udid), "zone");
}

/**
 * Atomic, because the dylib may read at any moment. The temp file sits next to the watched
 * directory, on the same volume: inside it, its creation would wake the dylib before the rename.
 */
export function writeTimeZoneFile(udid: string, zone: string): void {
  ensureStateDir();
  const file = timeZoneFile(udid);
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${dirname(file)}.${basename(file)}.${process.pid}.tmp`;
  writeFileSync(temp, `${zone}\n`);
  renameSync(temp, file);
  removeChangeMarkers(file);
}

/**
 * Each post of the significant time change for a change is claimed by one app with a marker
 * next to the file, named from the file it applied and the post, so one app posts it for the apps
 * that applied the change before it went out
 * (Sources/ServeSimCapabilityLoader/significant-time-change.h). An app claims 250 ms after it
 * applies, so right after the rename every marker names an earlier file. Markers are a few
 * bytes, so one that cannot be removed does not fail the write.
 */
function removeChangeMarkers(file: string): void {
  const prefix = `${basename(file)}.posted.`;
  let names: string[];
  try {
    names = readdirSync(dirname(file));
  } catch {
    return;
  }
  for (const name of names.filter((entry) => entry.startsWith(prefix))) {
    try {
      unlinkSync(join(dirname(file), name));
    } catch {}
  }
}

export function timeZoneDylib(): string {
  return join(capabilityLoaderDir(), "libServeSimTimeZone.dylib");
}

export const TIME_ZONE_CAPABILITY = "time-zone";

// Not registered for `--enable`: it only means something with a zone, set through `ui time-zone`.
const timeZoneCapability: CapabilityDefinition = {
  name: TIME_ZONE_CAPABILITY,
  defaultEnabled: false,
  // Apple apps too: Safari and Settings should agree with the app under test.
  scope: "allApps",
  async setEnabled({ udid, enabled }) {
    if (!enabled) return null;
    const dylib = timeZoneDylib();
    if (!existsSync(dylib)) {
      throw new Error(
        `${dylib} is missing, so running apps cannot switch zones. Run \`bun run build\` in ` +
          `packages/serve-sim to build the native artifacts, then retry.`,
      );
    }
    return { dylib, env: { SERVE_SIM_TIME_ZONE_FILE: timeZoneFile(udid) } };
  },
};

/**
 * A live process that already owns the device's loader state, so it removes the insert when it
 * exits (LLP 0007), or null. Never a detached stream helper: those do not arm the loader.
 */
export function deviceSessionPid(udid: string): number | null {
  const state = readLaunchState(udid);
  if (!state) return null;
  const owners = [
    ...(state.sessionPids ?? []),
    ...Object.values(state.capabilities).flatMap((record) => record.ownerPids),
  ];
  return owners[0] ?? null;
}

/**
 * Owned by the device's session, like any capability, so it ends with that session. With no
 * session, apps get the zone from launchd at their next launch. No relaunch: the dylib switches apps.
 */
export async function setTimeZoneCapability(udid: string, enabled: boolean): Promise<void> {
  await configureSessionCapability(
    udid,
    timeZoneCapability,
    { enabled, relaunch: false },
    deviceSessionPid,
  );
}

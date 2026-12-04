import { mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "fs";
import { basename, dirname, join } from "path";
import { readLaunchState } from "./capabilities/runtime/state";
import { ensureStateDir, stateDir } from "./state-paths";

// A capability whose dylib follows a value that changes while apps run keeps that value in a
// file the dylib watches: the loader never reloads a dylib, so the value cannot travel in the
// capability config.

/** One directory per capability and device, so other devices' writes do not wake the dylib. */
export function capabilityFileDir(name: string, udid: string): string {
  return join(stateDir(), `${name}-${encodeURIComponent(udid)}`);
}

/**
 * Atomic, because the dylib may read at any moment. The temp file sits next to the watched
 * directory, on the same volume: inside it, its creation would wake the dylib before the rename.
 */
export function writeCapabilityFile(file: string, text: string): void {
  ensureStateDir();
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${dirname(file)}.${basename(file)}.${process.pid}.tmp`;
  writeFileSync(temp, `${text}\n`);
  renameSync(temp, file);
  removeChangeMarkers(file);
}

/**
 * The time-zone and clock dylibs claim each post of the significant time change with a marker
 * next to the file, named from the file they applied, the value and the post, so one app posts it
 * for the apps that applied the change before it went out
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

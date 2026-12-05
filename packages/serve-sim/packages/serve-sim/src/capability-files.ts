import { mkdirSync, renameSync, writeFileSync } from "fs";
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
    ...Object.values(state.capabilities).map((record) => record.ownerPid),
  ];
  return owners.find((pid) => pid !== null) ?? null;
}

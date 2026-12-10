import { readFileSync, renameSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { parseResidentEgressRecord } from "../../resident-egress-state";
import type { CapabilityLoadPhase, CapabilityScope } from "./capability";
import { ensureStateDir, stateDir, stateFileForDevice } from "../../state-paths";

export function isSimulatorUdid(value: string): boolean {
  return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
}

/** Keep legacy non-UUID state keys unchanged. */
export function canonicalDeviceKey(value: string): string {
  return isSimulatorUdid(value) ? value.toUpperCase() : value;
}

function isCapabilityScope(value: unknown): value is CapabilityScope {
  return value === "userApps" || value === "allApps" || value === "allProcesses";
}

/** The native launchd_sim process, including its microsecond start time. */
export interface SimulatorBootIdentity {
  pid: number;
  startedAt: string;
}

export interface Capability {
  name: string;
  dylib: string;
  env?: Record<string, string>;
  scope: CapabilityScope;
  loadDelayMs?: number;
  loadPhase?: CapabilityLoadPhase;
  /** A boot-scoped capability is never republished for another launchd_sim process. */
  bootSession?: string;
}

export interface RecordedCapability extends Capability {
  /** The app to relaunch, when one was named. Never narrows what loads. */
  bundleId: string | null;
  /** Empty keeps the capability alive after a one-shot command exits. */
  ownerPids: number[];
  /** Boot enrollment survives session release; policy changes do not withdraw it. */
  resident?: {
    /** Null only between preboot preparation and binding the new Simulator boot. */
    boot: SimulatorBootIdentity | null;
    warmupPolicy: "passthrough" | "block";
    assets?: { hashes: Record<string, string>; pageIdentity: string };
    /** ABI of the pinned loader copy; absent when an older install enrolled the boot. */
    loaderAbi?: number;
  };
}

export interface LaunchState {
  sessionPids?: number[];
  /**
   * ABI of the loader each owning session armed; absent on sessions from older installs and on
   * sessions that armed a resident loader copy with no recorded ABI.
   */
  sessionLoaderAbis?: Record<number, number>;
  /** Private adoption reserves the device before boot; detached previews must leave it alone. */
  exclusivePid?: number;
  bundleId?: string;
  launchArgs: string[];
  capabilities: Record<string, RecordedCapability>;
}

function stateFile(udid: string): string {
  return join(stateDir(), `launch-${udid}.json`);
}

export function ownerIsGone(ownerPid: number | null): boolean {
  if (ownerPid === null) return false;
  try {
    process.kill(ownerPid, 0);
    return false;
  } catch {
    return true;
  }
}

function readOwnershipFile(file: string, udid: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Cannot read ownership for Simulator ${udid}.`, { cause: error });
  }
}

function isOwnershipRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isOwnerPid(pid: unknown): pid is number {
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 1;
}

/** Malformed owners return `undefined`, which the ownership check rejects. */
function recordOwnerPids(record: Record<string, unknown>): unknown[] {
  if (!("ownerPids" in record)) return [record.ownerPid];
  const { ownerPids } = record;
  if (!Array.isArray(ownerPids) || !ownerPids.every(isOwnerPid)) return [undefined];
  // A one-shot capability is persistent, just as legacy ownerPid: null was.
  return ownerPids.length > 0 ? ownerPids : [null];
}

export class EgressOwnershipError extends Error {}

/** Call under the device lock, before reserving it, changing policy or shutting it down. */
export function assertDeviceOwnership(
  udid: string,
  ownerPid: number,
  operation: "exclusive" | "egressPolicy" = "exclusive",
): void {
  const launchFile = stateFile(udid);
  const saved = readOwnershipFile(launchFile, udid);
  const raw = saved === undefined ? {} : saved;
  if (
    !isOwnershipRecord(raw) ||
    (raw.sessionPids !== undefined && !Array.isArray(raw.sessionPids)) ||
    (raw.capabilities !== undefined && !isOwnershipRecord(raw.capabilities))
  ) {
    throw new Error(`Cannot read ownership for Simulator ${udid}.`);
  }
  const egress = operation === "egressPolicy";
  const preview = readOwnershipFile(stateFileForDevice(udid), udid);
  const capabilities = Object.entries(raw.capabilities ?? {}).flatMap(([key, record]) => {
    if (!isOwnershipRecord(record)) return [undefined];
    if (egress && (record.resident !== undefined || record.scope === "allProcesses")) {
      parseResidentEgressRecord(key, record, launchFile);
      return [];
    }
    const owners = recordOwnerPids(record);
    return egress ? owners.filter((pid) => pid !== null) : owners;
  });
  const owners: unknown[] = [
    ...(raw.sessionPids ?? []),
    ...capabilities,
    ...(raw.exclusivePid === undefined ? [] : [raw.exclusivePid]),
  ];
  if (preview !== undefined) owners.push(isOwnershipRecord(preview) ? preview.pid : undefined);
  if (!owners.every((pid): pid is number | null => (!egress && pid === null) || isOwnerPid(pid)))
    throw new Error(`Cannot read ownership for Simulator ${udid}.`);
  const anotherOwner = owners.some((pid) => {
    if (pid === ownerPid) return false;
    if (!egress || pid === null) return !ownerIsGone(pid);
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
      throw new Error(`Cannot verify ownership for Simulator ${udid}.`, { cause: error });
    }
  });
  if (anotherOwner && egress)
    throw new EgressOwnershipError(
      `Resident egress on ${udid} belongs to another session; stop it before changing policy.`,
    );
  if (anotherOwner) throw new Error(`Cannot use Simulator ${udid}: another session still owns it.`);
}

export function readLaunchState(udid: string, retainOwnerPid?: number): LaunchState | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(stateFile(udid), "utf-8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const { bundleId, launchArgs, capabilities, sessionPids, sessionLoaderAbis, exclusivePid } =
    parsed as Partial<LaunchState>;
  const loaderAbis = Object.fromEntries(
    Object.entries(sessionLoaderAbis ?? {}).filter(
      ([pid, abi]) =>
        Number.isInteger(Number(pid)) &&
        Number(pid) > 0 &&
        Number.isInteger(abi) &&
        abi > 0 &&
        !ownerIsGone(Number(pid)),
    ),
  );
  return {
    ...(Object.keys(loaderAbis).length ? { sessionLoaderAbis: loaderAbis } : {}),
    ...(exclusivePid === undefined ? {} : { exclusivePid }),
    ...(typeof bundleId === "string" && bundleId ? { bundleId } : {}),
    launchArgs: Array.isArray(launchArgs)
      ? launchArgs.filter((arg): arg is string => typeof arg === "string")
      : [],
    capabilities: recordedCapabilities(capabilities, stateFile(udid), retainOwnerPid),
    ...(Array.isArray(sessionPids)
      ? {
          sessionPids: sessionPids.filter(
            (pid) => Number.isInteger(pid) && pid > 0 && !ownerIsGone(pid),
          ),
        }
      : {}),
  };
}

// Ordinary malformed/stale records are discarded; resident evidence must reject instead.
function recordedCapabilities(
  value: unknown,
  file: string,
  retainOwnerPid?: number,
): Record<string, RecordedCapability> {
  if (typeof value !== "object" || value === null) return {};
  const kept: Record<string, RecordedCapability> = {};
  for (const [key, record] of Object.entries(value)) {
    if (typeof record !== "object" || record === null) continue;
    const { ownerPid: legacyOwnerPid, ...rest } = record as Partial<RecordedCapability> & {
      ownerPid?: number | null;
    };
    const { name, dylib, scope, bundleId, ownerPids, resident } = rest;
    if (resident !== undefined || scope === "allProcesses") {
      kept[key] = parseResidentEgressRecord(key, record, file);
      continue;
    }
    if (typeof name !== "string" || typeof dylib !== "string" || !isCapabilityScope(scope)) {
      continue;
    }
    const declared = Array.isArray(ownerPids)
      ? ownerPids
      : typeof legacyOwnerPid === "number"
        ? [legacyOwnerPid]
        : [];
    const owners = declared.filter(
      (pid) => Number.isInteger(pid) && pid > 0 && (pid === retainOwnerPid || !ownerIsGone(pid)),
    );
    if (declared.length > 0 && owners.length === 0) continue;
    kept[key] = {
      ...(rest as RecordedCapability),
      bundleId: typeof bundleId === "string" ? bundleId : null,
      ownerPids: owners,
    };
  }
  return kept;
}

export function clearLaunchState(udid: string): void {
  const previous = readLaunchState(udid);
  const resident = Object.fromEntries(
    Object.entries(previous?.capabilities ?? {}).filter(([, capability]) => capability.resident),
  );
  if (Object.keys(resident).length) {
    writeLaunchState(udid, { launchArgs: [], capabilities: resident });
    return;
  }
  try {
    unlinkSync(stateFile(udid));
  } catch {}
}

export function writeLaunchState(udid: string, state: LaunchState): void {
  ensureStateDir();
  const target = stateFile(udid);
  const temp = `${target}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(state));
  renameSync(temp, target);
}

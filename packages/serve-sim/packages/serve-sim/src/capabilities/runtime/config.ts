import { existsSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname, isAbsolute, join } from "path";
import type { CapabilityScope } from "./capability";
import {
  canonicalDeviceKey,
  readLaunchState,
  type LaunchState,
  type RecordedCapability,
} from "./state";
import { ensureStateDir, stateDir } from "../../state-paths";
import {
  CAPABILITY_LOADER_ABI,
  WALL_CLOCK_LOADER_ABI,
  capabilityLoaderPath as packagedCapabilityLoaderPath,
} from "./assets";
import { fileExportsSymbol } from "./mach-o";

export { CAPABILITY_LOADER_ABI, WALL_CLOCK_LOADER_ABI, capabilityLoaderDir } from "./assets";

export function capabilityLoaderPath(udid?: string): string {
  const canonical = udid ? canonicalDeviceKey(udid) : undefined;
  const enrolled = canonical ? readLaunchState(canonical)?.capabilities.egressGuard : undefined;
  if (enrolled?.resident) return join(dirname(enrolled.dylib), "libServeSimCapabilityLoader.dylib");
  return packagedCapabilityLoaderPath();
}

/** Throws when the capability loader is not built, because no capability can be published without it. */
export function assertCapabilityLoaderBuilt(udid?: string): void {
  const dylib = capabilityLoaderPath(udid);
  if (existsSync(dylib)) return;
  throw new Error(
    `Capability loader not built: ${dylib} is missing. Run \`bun run packages/serve-sim/build.ts\` ` +
      `to build the native artifacts, then retry.`,
  );
}

/**
 * The ABI of the loader that capabilityLoaderPath(udid) names. A resident egress copy has the ABI
 * its enrollment recorded. An older install records none: when it enrolled the boot, or when it
 * rewrote the enrollment without the field. The pinned copy then has the wall-clock ABI when it
 * exports the wall-clock hook, and none otherwise.
 */
// @ref LLP 0007#the-wall-clock — a resident boot's loader ABI comes from its enrollment or its pinned image
export function capabilityLoaderAbi(udid: string): number | undefined {
  const enrolled = readLaunchState(canonicalDeviceKey(udid))?.capabilities.egressGuard?.resident;
  if (!enrolled) return CAPABILITY_LOADER_ABI;
  if (enrolled.loaderAbi !== undefined) return enrolled.loaderAbi;
  return fileExportsSymbol(capabilityLoaderPath(udid), "_serve_sim_set_wall_clock_offset")
    ? WALL_CLOCK_LOADER_ABI
    : undefined;
}

// Same value as MAX_CONFIG_BYTES in Sources/ServeSimCapabilityLoader/serve-sim-capability-loader.c.
export const MAX_CONFIG_BYTES = 64 * 1024;
/** The scope tokens the capability loader matches on. */
const SCOPE_TOKEN: Record<CapabilityScope, string> = {
  userApps: "user",
  allApps: "all",
  allProcesses: "process",
};

function assertNoSeparators(what: string, value: string): void {
  const found = [...value].find(
    (character) => character === "\t" || character === "\n" || character === ";",
  );
  if (found !== undefined) {
    throw new Error(
      `${what} contains ${JSON.stringify(found)}, which separates fields in the capability ` +
        `config the capability loader reads. Remove it, or pass the value through a file instead.`,
    );
  }
}

export function formatCapabilityConfig(capabilities: Record<string, RecordedCapability>): string {
  const lines = Object.values(capabilities).map((capability) => {
    assertNoSeparators(`Dylib path for ${capability.name}`, capability.dylib);
    const env = Object.entries(capability.env ?? {})
      .map(([key, value]) => {
        assertNoSeparators(`Environment name ${key} for ${capability.name}`, key);
        assertNoSeparators(`Environment value for ${key} in ${capability.name}`, value);
        if (key.includes("=")) {
          throw new Error(
            `Environment name ${JSON.stringify(key)} for ${capability.name} contains "=", which ` +
              `separates the name from the value. Rename it.`,
          );
        }
        return `${key}=${value}`;
      })
      .join(";");
    const phase = capability.loadPhase ?? "deferred";
    if (capability.scope === "allProcesses" && phase !== "startup") {
      throw new Error(`All-process capability ${capability.name} is startup-only.`);
    }
    if (phase !== "startup" && phase !== "deferred" && phase !== "startupAndDeferred") {
      throw new Error(
        `Unknown load phase for ${capability.name}: ${phase}. Use startup, deferred, or startupAndDeferred.`,
      );
    }
    if (
      phase !== "deferred" &&
      (!isAbsolute(capability.dylib) ||
        capability.dylib.includes(":") ||
        (capability.loadDelayMs ?? 0) !== 0)
    ) {
      throw new Error(
        `Startup capability ${capability.name} requires an absolute path without colons and no load delay.`,
      );
    }
    const fields = [
      SCOPE_TOKEN[capability.scope],
      capability.dylib,
      env,
      capability.loadDelayMs ?? 0,
    ];
    const deferred = fields.join("\t");
    if (phase === "deferred") return deferred;
    const startup = `startup\t${deferred}`;
    return phase === "startup" ? startup : `${startup}\n${deferred}`;
  });
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

export function renderCapabilityConfig(state: LaunchState): string {
  const contents = formatCapabilityConfig(state.capabilities);
  const size = Buffer.byteLength(contents, "utf8");
  if (size >= MAX_CONFIG_BYTES - 1) {
    throw new Error(
      `Capability config is ${size} bytes, over the ${MAX_CONFIG_BYTES} byte limit the capability loader ` +
        `can read. The capability loader would load nothing. Disable capabilities you are not using, or ` +
        `shorten the environment values passed to them.`,
    );
  }
  return contents;
}

export function capabilityConfigPath(udid: string): string {
  return join(stateDir(), `capabilities-${udid}.conf`);
}

export function commitCapabilityConfig(udid: string, contents: string): void {
  assertResidentConfigRetained(udid, contents);
  ensureStateDir();
  const target = capabilityConfigPath(udid);
  const temp = `${target}.${process.pid}.tmp`;
  writeFileSync(temp, contents);
  renameSync(temp, target);
}

// @ref LLP 0007.000#enrollment-and-policy — surviving inserts/config are ownership evidence even when launch JSON is lost
export function assertResidentConfigRetained(udid: string, contents: string): void {
  assertResidentMetadataPresent(udid);
  const resident = Object.values(readLaunchState(udid)?.capabilities ?? {}).filter(
    (capability) => capability.resident,
  );
  for (const capability of resident) {
    const expected = formatCapabilityConfig({ [capability.name]: capability }).trimEnd();
    if (!contents.split("\n").includes(expected)) {
      throw new Error(
        `Cannot withdraw resident egress startup config on ${udid}; change policy instead.`,
      );
    }
  }
}

/** Surviving inserts/config require valid launch metadata, even for observation or cleanup. */
export function assertResidentMetadataPresent(udid: string): void {
  const canonical = canonicalDeviceKey(udid);
  if (canonical !== udid) {
    if (
      Object.values(readLaunchState(canonical)?.capabilities ?? {}).some(
        (capability) => capability.resident,
      )
    )
      throw new Error(
        `Resident egress requires the canonical device ID ${canonical}; its config cannot be published under an alias.`,
      );
    assertResidentMetadataPresent(canonical);
  }
  const resident = Object.values(readLaunchState(udid)?.capabilities ?? {}).filter(
    (capability) => capability.resident,
  );
  let previous = "";
  try {
    previous = readFileSync(capabilityConfigPath(udid), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const enrolled =
    managedStartupDylibs(udid).some((path) => path.endsWith("/libServeSimEgressGuard.dylib")) ||
    previous.split("\n").some((line) => line.startsWith("startup\tprocess\t"));
  if (enrolled && resident.length === 0) {
    throw new Error(
      `Cannot update resident egress config on ${udid}: launch metadata is unavailable; retain the existing enrollment.`,
    );
  }
}

function startupInsertStatePath(udid: string): string {
  return join(stateDir(), `capability-inserts-${udid}.json`);
}

export function managedStartupDylibs(udid: string): string[] {
  let contents: string;
  try {
    contents = readFileSync(startupInsertStatePath(udid), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const paths: unknown = JSON.parse(contents);
  if (
    !Array.isArray(paths) ||
    !paths.every((path) => typeof path === "string" && isAbsolute(path) && !path.includes(":"))
  ) {
    throw new Error(
      `Invalid startup capability ownership for ${udid}. Reboot the simulator before repairing its state.`,
    );
  }
  return paths;
}

export function writeManagedStartupDylibs(udid: string, paths: string[]): void {
  ensureStateDir();
  const target = startupInsertStatePath(udid);
  const temp = `${target}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify([...new Set(paths)]));
  renameSync(temp, target);
}

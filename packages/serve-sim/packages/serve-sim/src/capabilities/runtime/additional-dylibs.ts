import { existsSync, statSync } from "fs";
import { isAbsolute, join } from "path";
import {
  capabilityConfigPath,
  capabilityLoaderDir,
  capabilityLoaderPath,
  assertResidentMetadataPresent,
} from "./config";
import { canonicalDeviceKey, readLaunchState } from "./state";

export function additionalDylibs(): string[] {
  return [...new Set((process.env.SERVE_SIM_ADDITIONAL_DYLIBS ?? "").split(":").filter(Boolean))];
}

// Cleanup still needs additionalDylibs() after a caller-owned file has disappeared.
export function validatedAdditionalDylibs(): string[] {
  const paths = additionalDylibs();
  for (const path of paths) {
    if (!isAbsolute(path) || !statSync(path, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(
        `SERVE_SIM_ADDITIONAL_DYLIBS needs absolute paths to existing dylibs: ${path}`,
      );
    }
  }
  return paths;
}

function residentBootState(udid: string) {
  const canonical = canonicalDeviceKey(udid);
  const state = readLaunchState(canonical);
  assertResidentMetadataPresent(canonical);
  return { canonical, resident: state?.capabilities.egressGuard };
}

// @ref LLP 0011#additional-boot-dylibs — simctl passes child variables into the simulator at boot.
export function simulatorBootEnv(
  udid: string,
  mode: "observe" | "boot" | "residentBoot" = "observe",
): NodeJS.ProcessEnv {
  const additional = validatedAdditionalDylibs();
  const { canonical, resident } = residentBootState(udid);
  const enrollment = resident?.resident;
  if (mode === "residentBoot" && (!enrollment || enrollment.boot))
    throw new Error("No pending resident egress boot enrollment");
  if (mode === "boot" && enrollment) {
    throw new Error(
      enrollment.boot
        ? "A new Simulator boot requires fresh resident egress enrollment; the previous page cannot be reused."
        : "Only resident egress startup can boot a pending enrollment.",
    );
  }
  if (!additional.length && !resident?.resident) return { ...process.env };
  const capture = join(capabilityLoaderDir(), "..", "simnet", "libSimNetProxy.dylib");
  // Apps of this boot can keep the boot insert and not get the later launchctl value, so a mic
  // image that is only armed after boot would never load. It does nothing until the capability
  // config enables `mic`.
  // @ref LLP 0011#additional-boot-dylibs — the boot insert has the built mic image too
  const mic = join(capabilityLoaderDir(), "..", "simmic", "libSimMicInjector.dylib");
  return {
    ...process.env,
    SIMCTL_CHILD_DYLD_INSERT_LIBRARIES: [
      ...new Set([
        ...(process.env.SIMCTL_CHILD_DYLD_INSERT_LIBRARIES ?? "").split(":").filter(Boolean),
        capabilityLoaderPath(resident?.resident ? canonical : udid),
        ...(resident?.resident ? [resident.dylib] : []),
        ...(existsSync(capture) ? [capture] : []),
        ...(existsSync(mic) ? [mic] : []),
        ...additional,
      ]),
    ].join(":"),
    SIMCTL_CHILD_SERVE_SIM_CAPABILITIES_CONFIG: capabilityConfigPath(
      resident?.resident ? canonical : udid,
    ),
  };
}

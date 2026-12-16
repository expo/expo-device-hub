import { execSync } from "child_process";
import { validatedAdditionalDylibs } from "./capabilities/runtime/additional-dylibs";
import { checkResidentEgressBoot } from "./egress";
import { assertNoResidentEgress } from "./egress-resources";
import { BOOT_TIMEOUT_MS, simctl } from "./simctl";
import { timeStartup } from "./startup-timing";

export { BOOT_TIMEOUT_MS } from "./simctl";

const SHUTDOWN_TIMEOUT_MS = 60_000;
const CONFIRM_BOOTED_TIMEOUT_MS = 10_000;

/**
 * UDID of a booted simulator, or null if none is booted. Prefers an iOS device
 * — a machine may also have a booted watchOS/tvOS sim, which `serve-sim`'s
 * tooling doesn't target.
 */
export function findBootedDevice(): string | null {
  try {
    const output = execSync("xcrun simctl list devices booted -j", { encoding: "utf-8" });
    const data = JSON.parse(output) as {
      devices: Record<string, Array<{ udid: string; name: string; state: string }>>;
    };
    let fallback: string | null = null;
    for (const [runtime, devices] of Object.entries(data.devices)) {
      for (const device of devices) {
        if (device.state !== "Booted") continue;
        if (/iOS/i.test(runtime)) return device.udid;
        fallback ??= device.udid;
      }
    }
    return fallback;
  } catch {}
  return null;
}

/**
 * Resolve a device name or UDID to a UDID. A UDID is normalized to uppercase; a name is
 * matched case-insensitively against `simctl list devices`. Exits the process
 * with a clear error when the name cannot be resolved.
 */
export function resolveDevice(nameOrUDID: string): string {
  return resolveDeviceMatches(nameOrUDID)[0]!;
}

/** All matching simulator UDIDs, so callers targeting existing streams can check live state. */
export function resolveDeviceMatches(nameOrUDID: string): string[] {
  if (/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i.test(nameOrUDID)) {
    return [nameOrUDID.toUpperCase()];
  }
  const matches: string[] = [];
  try {
    const output = execSync("xcrun simctl list devices -j", { encoding: "utf-8" });
    const data = JSON.parse(output) as {
      devices: Record<string, Array<{ udid: string; name: string; state: string }>>;
    };
    for (const runtime of Object.values(data.devices)) {
      for (const device of runtime) {
        if (device.name.toLowerCase() === nameOrUDID.toLowerCase()) matches.push(device.udid);
      }
    }
  } catch {}
  if (matches.length > 0) return matches;
  console.error(`Could not resolve device: ${nameOrUDID}`);
  process.exit(1);
}

/** Canonical device identity for native capture, without exiting a middleware host. */
export class DeviceResolutionError extends Error {}

export async function resolveBootedDeviceAsync(nameOrUDID: string): Promise<string> {
  return resolveDeviceAsync(nameOrUDID, { bootedOnly: true });
}

/** Resolve aliases without exiting the host; prefer a booted match when names repeat. */
export async function resolveDeviceAsync(
  nameOrUDID: string,
  { bootedOnly = false, preferLiteralBootedName = false } = {},
): Promise<string> {
  if (/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i.test(nameOrUDID))
    return nameOrUDID.toUpperCase();
  const name = nameOrUDID.toLowerCase();
  const bootedAlias = name === "booted";
  const checkBootedName = bootedAlias && preferLiteralBootedName;
  const { devices } = JSON.parse(
    await simctl(["list", "devices", ...(bootedOnly && !checkBootedName ? ["booted"] : []), "-j"]),
  ) as {
    devices: Record<string, Array<{ udid: string; name: string; state: string }>>;
  };
  const all = Object.values(devices).flat();
  const named =
    bootedAlias && !checkBootedName
      ? []
      : all.filter((device) => device.name.toLowerCase() === name);
  const candidates = bootedAlias && named.length === 0 ? all : named;
  const booted = candidates.filter((device) => device.state === "Booted");
  const matches = bootedOnly || booted.length > 0 ? booted : named;
  if (matches.length !== 1)
    throw new DeviceResolutionError(
      matches.length
        ? bootedOnly
          ? "Several booted simulators match; specify a simulator UDID."
          : "Several simulators match; specify a simulator UDID."
        : bootedOnly
          ? "No booted simulator matches that device name."
          : "No simulator matches that device name.",
    );
  return matches[0]!.udid.toUpperCase();
}

// Match simctl output, not the command echoed in every execution error.
export function isAlreadyShutDown(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /Unable to shutdown device in current state: Shutdown/i.test(text);
}

export function isDeviceNotBooted(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /because device is not booted/i.test(text);
}

export async function shutdownDevice(udid: string): Promise<void> {
  assertNoResidentEgress(udid, "Simulator shutdown");
  await simctl(["shutdown", udid], SHUTDOWN_TIMEOUT_MS).catch((error: unknown) => {
    if (!isAlreadyShutDown(error)) throw error;
  });
}

export async function getDeviceState(
  udid: string,
  { availableOnly = false, iosOnly = false } = {},
): Promise<string | null> {
  const { devices } = JSON.parse(await simctl(["list", "devices", "-j"])) as {
    devices: Record<string, { udid: string; state: string; isAvailable?: boolean }[]>;
  };
  const target = udid.toUpperCase();
  const device = Object.entries(devices)
    .filter(
      ([runtime]) => !iosOnly || runtime.startsWith("com.apple.CoreSimulator.SimRuntime.iOS-"),
    )
    .flatMap(([, runtimeDevices]) => runtimeDevices)
    .find((item) => item.udid.toUpperCase() === target);
  if (availableOnly && device?.isAvailable === false) return null;
  return device?.state ?? null;
}

export async function bootDevice(
  udid: string,
  options: { allowBootedRecovery?: boolean } = {},
): Promise<void> {
  const resident = await checkResidentEgressBoot(udid);
  if (resident) {
    await simctl(["bootstatus", udid], BOOT_TIMEOUT_MS);
    await checkResidentEgressBoot(udid, resident);
    return;
  }
  validatedAdditionalDylibs();
  await timeStartup(
    "simulator-boot",
    async () => {
      if ((await getDeviceState(udid).catch(() => null)) === "Booted") return;
      await simctl(["boot", udid], BOOT_TIMEOUT_MS).catch((error: unknown) => {
        if (
          !options.allowBootedRecovery &&
          !/current state: Booted/i.test(error instanceof Error ? error.message : String(error))
        )
          throw error;
      });
    },
    udid,
  );
  validatedAdditionalDylibs();
  // @ref LLP 0011#boot-is-a-readiness-barrier — adoption requires bootstatus; the grid retains its state-readback recovery.
  try {
    await timeStartup(
      "simulator-bootstatus",
      () => simctl(["bootstatus", udid, "-b"], BOOT_TIMEOUT_MS),
      udid,
    );
  } catch (error) {
    validatedAdditionalDylibs();
    if (options.allowBootedRecovery) {
      try {
        if ((await getDeviceState(udid)) === "Booted") return;
      } catch {}
    }
    throw error;
  }
}

/**
 * The readiness barrier alone, for a device that this process already prepared. Without `-b` it
 * does not boot a device that shut down, which would lose its capability loader; it times out.
 */
export async function confirmDeviceBooted(udid: string): Promise<void> {
  const resident = await checkResidentEgressBoot(udid);
  await timeStartup(
    "simulator-bootstatus",
    () => simctl(["bootstatus", udid], CONFIRM_BOOTED_TIMEOUT_MS),
    udid,
  );
  if (resident) await checkResidentEgressBoot(udid, resident);
}

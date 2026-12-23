import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { capabilityConfigPath, formatCapabilityConfig } from "../capabilities/runtime/config";
import { writeLaunchState } from "../capabilities/runtime/state";
import type { ResidentEgressRecord } from "../resident-egress-state";
import { ensureStateDir } from "../state-paths";

/**
 * A resident egress enrollment on a booted Simulator whose session is this process. Its pinned
 * files hash as recorded and its boot-identity helper reports the recorded boot, so the boot
 * checks pass with no Simulator. Each boot check adds a line to `bootChecks`. Without
 * `loaderAbi`, it is an enrollment by an install that recorded no ABI for its pinned loader.
 * `loader` is the pinned loader image; by default, a file that is not one.
 */
export function enrollResidentEgress(
  udid: string,
  { loaderAbi, loader }: { loaderAbi?: number; loader?: Uint8Array } = {},
): {
  guard: ResidentEgressRecord;
  bootChecks: string;
} {
  const directory = mkdtempSync(join(ensureStateDir(), `egress-${udid}-`));
  const bootChecks = join(directory, "boot-checks");
  const boot = { pid: 123, startedAt: "1720000000:42" };
  const files: Record<string, string | Uint8Array> = {
    "libServeSimEgressGuard.dylib": "guard fixture, not a native image",
    "libServeSimCapabilityLoader.dylib": loader ?? "pinned loader fixture, not a native image",
    "serve-sim-egress-control": "#!/bin/sh\nexit 1\n",
    "serve-sim-egress-boot-identity": `#!/bin/sh\necho >> '${bootChecks}'\necho '${JSON.stringify(boot)}'\n`,
    "serve-sim-egress-check": "#!/bin/sh\nexit 1\n",
  };
  const hashes: Record<string, string> = {};
  for (const [name, contents] of Object.entries(files)) {
    writeFileSync(join(directory, name), contents, {
      mode: name.endsWith(".dylib") ? 0o400 : 0o500,
    });
    hashes[name] = createHash("sha256").update(contents).digest("hex");
  }
  const page = join(directory, "policy");
  writeFileSync(page, Buffer.alloc(4096), { mode: 0o600 });
  const { dev, ino } = lstatSync(page, { bigint: true });
  const guard: ResidentEgressRecord = {
    name: "egressGuard",
    scope: "allProcesses",
    loadPhase: "startup",
    dylib: join(directory, "libServeSimEgressGuard.dylib"),
    env: { SERVE_SIM_EGRESS_POLICY_FILE: page },
    bundleId: null,
    ownerPids: [],
    resident: {
      boot,
      warmupPolicy: "block",
      assets: { hashes, pageIdentity: `${dev}:${ino}` },
      ...(loaderAbi === undefined ? {} : { loaderAbi }),
    },
  };
  writeLaunchState(udid, {
    sessionPids: [process.pid],
    launchArgs: [],
    capabilities: { egressGuard: guard },
  });
  writeFileSync(capabilityConfigPath(udid), formatCapabilityConfig({ egressGuard: guard }));
  return { guard, bootChecks };
}

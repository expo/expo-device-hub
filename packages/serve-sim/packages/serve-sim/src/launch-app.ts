import type { CapabilityOverrides } from "./capabilities";
import { checkResidentEgressBoot } from "./egress";
import { applyDefaultCapabilities, launchApp } from "./launch-manager";
import type { SimulatorBootIdentity } from "./launch-state";

export async function launchAppAsync(
  udid: string,
  {
    bundleId,
    launchArgs,
    openUrl,
    capabilities = {},
    residentBoot,
  }: {
    bundleId: string;
    launchArgs: string[];
    openUrl?: string;
    capabilities?: CapabilityOverrides;
    residentBoot?: SimulatorBootIdentity;
  },
): Promise<void> {
  if (residentBoot) await checkResidentEgressBoot(udid, residentBoot);
  await applyDefaultCapabilities(udid, bundleId, capabilities);
  await launchApp(udid, { bundleId, launchArgs, restart: true, openUrl, residentBoot });
}

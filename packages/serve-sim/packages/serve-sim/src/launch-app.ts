import type { CapabilityOverrides } from "./capabilities/runtime/capability";
import {
  applyDefaultCapabilities,
  residentBootVerifier,
  withAppLaunchState,
} from "./capabilities/runtime/manager";
import { assertResidentMetadataPresent } from "./capabilities/runtime/config";
import { withLaunchStateLock } from "./capabilities/runtime/lock";
import {
  preapproveUrlSchemeAsync,
  startTarget,
  terminateForRelaunch,
  writeUrlSchemeApprovalAsync,
} from "./app-launch-host";
import { simctl } from "./simctl";
import { timeStartup } from "./startup-timing";
import { checkResidentEgressBoot } from "./egress";
import { readLaunchState, type SimulatorBootIdentity } from "./capabilities/runtime/state";

/** Prepare a new app process while holding the device lock through stop and restart. */
export async function relaunchAppWithPreparation<T>(
  udid: string,
  bundleId: string,
  prepare: () => Promise<T>,
  discardPreparation: (prepared: T) => Promise<void>,
): Promise<T> {
  return await withLaunchStateLock(udid, async () => {
    // @ref LLP 0007.000#startup-and-adoption — the launch lock cannot prevent an external reboot.
    assertResidentMetadataPresent(udid);
    const state = readLaunchState(udid) ?? { launchArgs: [], capabilities: {} };
    const verifyBoot = residentBootVerifier(udid, state);
    const restart = async () => {
      if (verifyBoot) await verifyBoot();
      await startTarget(udid, bundleId, state);
    };
    if (verifyBoot) await verifyBoot();
    await terminateForRelaunch(udid, bundleId);
    if (verifyBoot) await verifyBoot();
    let prepared: T;
    try {
      prepared = await prepare();
    } catch (error) {
      try {
        await restart();
      } catch (restartError) {
        throw new AggregateError(
          [error, restartError],
          `Could not prepare the relaunch or restart ${bundleId}.`,
        );
      }
      throw error;
    }
    try {
      await restart();
    } catch (error) {
      // Remove preparation before another launch can pick it up.
      try {
        await discardPreparation(prepared);
      } catch (discardError) {
        throw new AggregateError(
          [error, discardError],
          `Could not restart ${bundleId} or discard its launch preparation.`,
        );
      }
      throw error;
    }
    return prepared;
  });
}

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

export async function launchApp(
  udid: string,
  {
    bundleId,
    launchArgs = [],
    restart = false,
    openUrl,
    residentBoot,
  }: {
    bundleId: string;
    launchArgs?: string[];
    restart?: boolean;
    openUrl?: string;
    residentBoot?: SimulatorBootIdentity;
  },
): Promise<void> {
  await withAppLaunchState(
    udid,
    { bundleId, launchArgs, residentBoot },
    async (verifyBoot) => {
      if (restart) {
        await timeStartup("app.launch.terminate", () => terminateForRelaunch(udid, bundleId), udid);
        if (verifyBoot) await verifyBoot();
      }
      await simctl(["launch", udid, bundleId, ...launchArgs]);
    },
    openUrl ? (verifyBoot) => openUrlInAppUnlocked(udid, bundleId, openUrl, verifyBoot) : undefined,
  );
}

async function openUrlInAppUnlocked(
  udid: string,
  bundleId: string,
  openUrl: string,
  verifyBoot?: () => Promise<unknown>,
): Promise<void> {
  if (verifyBoot) await verifyBoot();
  await preapproveUrlSchemeAsync(udid, bundleId, openUrl);
  if (verifyBoot) await verifyBoot();
  await simctl(["openurl", udid, openUrl]);
}

export async function openUrlInApp(udid: string, bundleId: string, openUrl: string): Promise<void> {
  await withLaunchStateLock(udid, () => {
    assertResidentMetadataPresent(udid);
    const verifyBoot = residentBootVerifier(udid, readLaunchState(udid));
    return openUrlInAppUnlocked(udid, bundleId, openUrl, verifyBoot);
  });
}

export async function approveUrlScheme(
  udid: string,
  bundleId: string,
  scheme: string,
): Promise<void> {
  await withLaunchStateLock(udid, () => writeUrlSchemeApprovalAsync(udid, bundleId, scheme));
}

export async function stopApp(udid: string, bundleId: string): Promise<void> {
  await withLaunchStateLock(udid, () => simctl(["terminate", udid, bundleId]));
}

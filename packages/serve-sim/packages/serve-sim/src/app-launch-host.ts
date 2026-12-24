import { simctl } from "./simctl";
import type { LaunchState } from "./capabilities/runtime/state";

const TERMINATE_TIMEOUT_MS = 15_000;

export function isAppRunningInLaunchctlList(output: string, bundleId: string): boolean {
  const prefix = `UIKitApplication:${bundleId}`;
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\t+/);
    if (parts.length < 3) continue;
    const pid = parts[0]!.trim();
    const label = parts[2]!.trim();
    if (!/^\d+$/.test(pid)) continue;
    if (label === prefix || label.startsWith(`${prefix}[`)) return true;
  }
  return false;
}

/** null when the check itself failed, which is not the same as "not running". */
async function isRunning(udid: string, bundleId: string): Promise<boolean | null> {
  const out = await simctl(["spawn", udid, "launchctl", "list"], 15_000).catch(() => null);
  if (out === null) return null;
  return isAppRunningInLaunchctlList(out, bundleId);
}

export async function terminateIfRunning(udid: string, bundleId: string): Promise<void> {
  let stopError: unknown;
  try {
    await simctl(["terminate", udid, bundleId], TERMINATE_TIMEOUT_MS);
    return;
  } catch (error) {
    stopError = error;
  }
  const running = await isRunning(udid, bundleId);
  if (running === false) return;
  if (running === null) {
    throw stopError;
  }
  const detail = stopError instanceof Error ? stopError.message : String(stopError);
  throw new Error(`Could not stop ${bundleId} on ${udid}: ${detail}`, { cause: stopError });
}

export async function terminateForRelaunch(udid: string, bundleId: string): Promise<void> {
  let stopError: unknown;
  try {
    await simctl(["terminate", udid, bundleId], TERMINATE_TIMEOUT_MS);
    return;
  } catch (error) {
    stopError = error;
  }
  const running = await isRunning(udid, bundleId);
  if (running === false) return;
  // The cause keeps a timed-out stop recognizable, so app.launch can retry it.
  throw new Error(
    running === null
      ? `Could not stop ${bundleId} on ${udid}, and could not check whether it is still running. ` +
          `Relaunching now would do nothing if it is. Check the simulator and retry.`
      : `Could not stop ${bundleId} on ${udid}, so it cannot be relaunched with its capabilities ` +
          `loaded. simctl terminate did not take effect within ${TERMINATE_TIMEOUT_MS / 1000}s. ` +
          `Stop the app yourself and retry.`,
    { cause: stopError },
  );
}

export async function relaunchTarget(
  udid: string,
  bundleId: string | null,
  state: LaunchState,
): Promise<void> {
  const target = bundleId ?? state.bundleId;
  if (!target) return;
  const args = target === state.bundleId ? state.launchArgs : [];
  await terminateForRelaunch(udid, target);
  await simctl(["launch", udid, target, ...args]);
}

const URL_SCHEME_APPROVAL_DOMAIN = "com.apple.launchservices.schemeapproval";
const URL_SCHEME_APPROVAL_KEY_PREFIX = "com.apple.CoreSimulator.CoreSimulatorBridge-->";

export async function preapproveUrlSchemeAsync(
  udid: string,
  bundleId: string,
  openUrl: string,
): Promise<void> {
  const scheme = new URL(openUrl).protocol.slice(0, -1);
  if (scheme === "http" || scheme === "https") return;
  try {
    await writeUrlSchemeApprovalAsync(udid, bundleId, scheme);
  } catch {
    console.error(
      `Could not pre-approve the ${scheme}: URL scheme for ${bundleId}. Opening the URL anyway; ` +
        `the Simulator may ask you to confirm it.`,
    );
  }
}

export async function writeUrlSchemeApprovalAsync(
  udid: string,
  bundleId: string,
  scheme: string,
): Promise<void> {
  await simctl(
    [
      "spawn",
      udid,
      "defaults",
      "write",
      URL_SCHEME_APPROVAL_DOMAIN,
      `${URL_SCHEME_APPROVAL_KEY_PREFIX}${scheme}`,
      "-string",
      bundleId,
    ],
    15_000,
  );
}

import { homedir } from "node:os";
import { runAdbDevices } from "./adb";
import { type AndroidUtilsResult, reportError, result } from "./errors";
import { isOnline, parseAdbDevices } from "./parse-adb-devices";
import { resolveAdbPath } from "./sdk-paths";

/**
 * Read online adb serials without AVD metadata, getprop or other-platform discovery.
 * Defaults to a one-second deadline and honors cancellation; failures return an empty list
 * with the failure in error.
 */
// @ref LLP 0024#warning — bounded Android discovery leaves time for the renderer probe
export async function listOnlineDeviceSerials({
  timeoutMs = 1_000,
  signal,
  adbPath,
}: {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Override SDK resolution for a custom adb installation. */
  adbPath?: string;
} = {}): Promise<AndroidUtilsResult<string[]>> {
  try {
    const listed = await runAdbDevices(adbPath ?? resolveAdbPath(process.env, homedir()), {
      timeoutMs,
      signal,
    });
    return result(
      listed.value
        ? parseAdbDevices(listed.value)
            .filter(isOnline)
            .map(({ serial }) => serial)
        : [],
      listed.error,
    );
  } catch (error) {
    return result([], reportError("[android-utils] Failed to list online device serials:", error));
  }
}

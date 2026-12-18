import { homedir } from "node:os";
import { defaultAvdGpu } from "./avd-gpu";
import {
  emulatorSerial,
  formatEmulatorCommand,
  prepareEmulatorCameraLaunch,
  spawnEmulator,
} from "./emulator";
import { type AndroidUtilsResult, reportError, result } from "./errors";
import { resolveEmulatorPath } from "./sdk-paths";
import type { BootDeviceOptions, BootedDevice, EmulatorExit } from "./types";

/**
 * Boot an AVD headlessly via the `emulator` binary.
 *
 * Spawns a detached, windowless emulator and returns as soon as the process is
 * launched — not once Android has finished booting; track readiness with adb
 * via the returned `serial`. `exited` resolves if the process dies — before
 * the device is adb-online that means the boot failed; the emulator's output
 * is discarded (the detached child outlives us), so failure reports point the
 * user at re-running the returned `command` to see it. Resolves `emulator`
 * from the Android SDK (see `resolveSdkRoot`). Without `options.gpu`, the GPU
 * mode is selected for the host only when the AVD has no saved GPU settings.
 * Saved or unreadable settings omit the flag so the emulator keeps control.
 * The result's `value` is `null`
 * if the process could not be spawned, with the invocation-specific failure in
 * `error`.
 */
export async function bootDevice(
  bootOptions: BootDeviceOptions,
): Promise<AndroidUtilsResult<BootedDevice | null>> {
  try {
    const mergedEnv = { ...process.env, ...bootOptions.env };
    const options = {
      ...bootOptions,
      gpu:
        bootOptions.gpu !== undefined
          ? bootOptions.gpu
          : await defaultAvdGpu(bootOptions.name, {
              env: mergedEnv,
            }),
    };
    const emulator = resolveEmulatorPath(mergedEnv, homedir());
    let effectiveOptions = options;
    if (options.camera) {
      const prepared = await prepareEmulatorCameraLaunch({
        emulatorPath: emulator,
        avdName: options.name,
        placeholderImagePath: options.camera.placeholderImagePath,
        fallbackArgs: options.camera.fallbackArgs,
        env: mergedEnv,
      });
      effectiveOptions = {
        ...options,
        extraArgs: [...prepared.args, ...(options.extraArgs ?? [])],
      };
    }
    const spawned = await spawnEmulator(emulator, effectiveOptions);
    if (spawned.error || !spawned.value) return result(null, spawned.error);
    const child = spawned.value;

    const exited = new Promise<EmulatorExit>((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal, error: null }));
      child.once("error", (error) =>
        resolve({
          code: null,
          signal: null,
          error: reportError("[android-utils] `emulator` process error:", error),
        }),
      );
    });

    return result({
      serial: emulatorSerial(effectiveOptions.port),
      pid: child.pid ?? null,
      command: formatEmulatorCommand(emulator, effectiveOptions),
      exited,
    });
  } catch (error) {
    return result(null, reportError("[android-utils] Failed to boot device:", error));
  }
}

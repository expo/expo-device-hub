import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { CAMERA_WATCHER_DEX_PATH, CameraWatcher } from "../src/camera.ts";
import { execText } from "../src/exec.ts";

const TEST_SERIAL = process.env.SERVE_EMU_TEST_SERIAL?.trim() || "";

async function adbShell(serial: string, args: string[]): Promise<string> {
  const res = await execText("adb", ["-s", serial, "shell", ...args], { timeout: 15_000 });
  if (res.status !== 0 || res.error) {
    throw new Error(
      `adb shell ${args.join(" ")} failed: ${res.stderr || res.error?.message || res.stdout}`,
    );
  }
  return res.stdout;
}

async function waitForSnapshot(
  watcher: CameraWatcher,
  predicate: (snapshot: ReturnType<CameraWatcher["getSnapshot"]>) => boolean,
  timeoutMs = 15_000,
): Promise<ReturnType<CameraWatcher["getSnapshot"]>> {
  const current = watcher.getSnapshot();
  if (predicate(current)) return current;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(
        new Error(
          `Timed out waiting for CameraWatcher snapshot after ${timeoutMs} ms (last=${JSON.stringify(watcher.getSnapshot())})`,
        ),
      );
    }, timeoutMs);
    const unsubscribe = watcher.subscribe((snapshot) => {
      if (predicate(snapshot)) {
        clearTimeout(timer);
        unsubscribe();
        resolve(snapshot);
      }
    });
  });
}

describe.skipIf(!TEST_SERIAL)("real emulator CameraWatcher DEX integration", () => {
  test("detects camera open/close, accelerometer physicalRotation, and mid-session attach on a real emulator", async () => {
    expect(existsSync(CAMERA_WATCHER_DEX_PATH)).toBe(true);

    // Ensure clean starting state: wake screen, dismiss keyguard, close stock camera, reset acceleration.
    await adbShell(TEST_SERIAL, ["input", "keyevent", "KEYCODE_WAKEUP"]).catch(() => {});
    await adbShell(TEST_SERIAL, ["wm", "dismiss-keyguard"]).catch(() => {});
    await adbShell(TEST_SERIAL, ["am", "force-stop", "com.android.camera2"]).catch(() => {});
    await execText("adb", ["-s", TEST_SERIAL, "emu", "sensor", "set", "acceleration", "0:9.81:0"], {
      timeout: 5_000,
    });
    await Bun.sleep(400);

    const watcher = new CameraWatcher({
      serial: TEST_SERIAL,
      sensorMode: "on",
    });
    let secondWatcher: CameraWatcher | null = null;
    try {
      watcher.start();
      const ready = await watcher.waitUntilInitialRead();
      expect(ready.mode).toBe("dex");
      expect(ready.cameras.length).toBeGreaterThanOrEqual(2);
      expect(ready.display).not.toBeNull();
      expect(ready.inUse).toBe(false);
      expect(ready.physicalRotation).toBe(0);

      // Launch stock Camera app -> expect instant inUse: true via AvailabilityCallback.
      await adbShell(TEST_SERIAL, ["am", "start", "-a", "android.media.action.STILL_IMAGE_CAMERA"]);
      const opened = await waitForSnapshot(watcher, (snap) => snap.inUse === true, 15_000);
      expect(opened.activeCameras.length).toBeGreaterThanOrEqual(1);

      // Mid-session attach: a second watcher starting while camera is already open reports inUse: true in ready.
      secondWatcher = new CameraWatcher({ serial: TEST_SERIAL });
      secondWatcher.start();
      const midReady = await secondWatcher.waitUntilInitialRead();
      expect(midReady.mode).toBe("dex");
      expect(midReady.inUse).toBe(true);
      expect(midReady.activeCameraIds.length).toBeGreaterThanOrEqual(1);
      await secondWatcher.dispose();
      secondWatcher = null;

      // Rotate accelerometer to landscape (9.81:0:0 -> physicalRotation 1) even if auto-rotate is locked.
      await execText(
        "adb",
        ["-s", TEST_SERIAL, "emu", "sensor", "set", "acceleration", "9.81:0:0"],
        { timeout: 5_000 },
      );
      const rotated = await waitForSnapshot(watcher, (snap) => snap.physicalRotation === 1, 5_000);
      expect(rotated.physicalRotation).toBe(1);

      // Restore upright portrait (0:9.81:0 -> physicalRotation 0).
      await execText(
        "adb",
        ["-s", TEST_SERIAL, "emu", "sensor", "set", "acceleration", "0:9.81:0"],
        { timeout: 5_000 },
      );
      await waitForSnapshot(watcher, (snap) => snap.physicalRotation === 0, 5_000);

      // Close stock Camera app -> expect inUse: false after debounce.
      await adbShell(TEST_SERIAL, ["am", "force-stop", "com.android.camera2"]);
      const closed = await waitForSnapshot(watcher, (snap) => snap.inUse === false, 10_000);
      expect(closed.activeCameraIds).toEqual([]);
    } finally {
      await secondWatcher?.dispose();
      await watcher.dispose();
      await adbShell(TEST_SERIAL, ["am", "force-stop", "com.android.camera2"]).catch(() => {});
      await execText(
        "adb",
        ["-s", TEST_SERIAL, "emu", "sensor", "set", "acceleration", "0:9.81:0"],
        { timeout: 5_000 },
      ).catch(() => {});
    }
  }, 60_000);
});

import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { createCameraEngineRegistry, readCameraMode, setCameraImage } from "../src/camera.ts";
import { execBuffer, execText } from "../src/exec.ts";
import { solidPng } from "./fixtures/png.ts";

const TEST_SERIAL = process.env.SERVE_EMU_TEST_SERIAL?.trim() || "";

async function solidJpeg(
  width: number,
  height: number,
  rgb: readonly [number, number, number],
): Promise<Uint8Array> {
  const buf = await sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: rgb[0], g: rgb[1], b: rgb[2] },
    },
  })
    .jpeg({ quality: 90 })
    .toBuffer();
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

async function adbText(serial: string, args: string[]): Promise<string> {
  const res = await execText("adb", ["-s", serial, ...args], { timeout: 15_000 });
  if (res.status !== 0 || res.error) {
    throw new Error(
      `adb ${args.join(" ")} failed: ${res.stderr || res.error?.message || res.stdout}`,
    );
  }
  return res.stdout;
}

async function dismissCameraFirstRunDialogs(serial: string): Promise<void> {
  const wantedLabels = new Set([
    "next",
    "while using the app",
    "only this time",
    "allow",
    "ok",
    "got it",
  ]);
  for (let attempt = 0; attempt < 5; attempt++) {
    await Bun.sleep(600);
    await execText("adb", ["-s", serial, "shell", "uiautomator", "dump", "/sdcard/cam_ui.xml"], {
      timeout: 10_000,
    });
    const dump = await execText("adb", ["-s", serial, "shell", "cat", "/sdcard/cam_ui.xml"], {
      timeout: 10_000,
    });
    const xml = dump.stdout;
    let tapped = false;
    for (const nodeMatch of xml.matchAll(/<node\b([^>]+)>/g)) {
      const attrs = nodeMatch[1]!;
      const text =
        attrs
          .match(/\btext="([^"]*)"/)?.[1]
          ?.trim()
          .toLowerCase() ?? "";
      const desc =
        attrs
          .match(/\bcontent-desc="([^"]*)"/)?.[1]
          ?.trim()
          .toLowerCase() ?? "";
      if (!wantedLabels.has(text) && !wantedLabels.has(desc)) continue;
      const bounds = attrs.match(/\bbounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
      if (!bounds) continue;
      const cx = Math.round((Number(bounds[1]) + Number(bounds[3])) / 2);
      const cy = Math.round((Number(bounds[2]) + Number(bounds[4])) / 2);
      await adbText(serial, ["shell", "input", "tap", String(cx), String(cy)]);
      tapped = true;
      break;
    }
    if (!tapped) return;
  }
}

async function waitForCameraOpen(serial: string, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const dump = await execText("adb", ["-s", serial, "shell", "dumpsys", "media.camera"], {
      timeout: 5_000,
    });
    if (/Active Camera Clients:[\s\S]*?Camera ID:\s*(?:10|11)\b/.test(dump.stdout)) {
      return;
    }
    await dismissCameraFirstRunDialogs(serial);
    await Bun.sleep(400);
  }
  throw new Error(`timed out waiting ${timeoutMs}ms for camera to open on ${serial}`);
}

async function sampleCenterPreviewRgb(
  serial: string,
): Promise<{ r: number; g: number; b: number }> {
  const res = await execBuffer("adb", ["-s", serial, "exec-out", "screencap", "-p"], {
    timeout: 15_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.status !== 0 || res.error) {
    throw new Error(`screencap failed: ${res.stderr || res.error?.message}`);
  }
  const img = sharp(res.stdout);
  const meta = await img.metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (width < 10 || height < 10) {
    throw new Error(`unexpected screencap size ${width}x${height}`);
  }
  // Sample the middle 40% x 35% of the screen where the stock camera preview sits.
  const left = Math.round(width * 0.3);
  const top = Math.round(height * 0.25);
  const cropWidth = Math.round(width * 0.4);
  const cropHeight = Math.round(height * 0.35);
  const { data, info } = await img
    .extract({ left, top, width: cropWidth, height: cropHeight })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  const pixels = info.width * info.height;
  for (let i = 0; i < data.length; i += 3) {
    rSum += data[i]!;
    gSum += data[i + 1]!;
    bSum += data[i + 2]!;
  }
  return {
    r: rSum / pixels,
    g: gSum / pixels,
    b: bSum / pixels,
  };
}

describe.skipIf(!TEST_SERIAL)("real emulator live camera feed integration", () => {
  test("switches live red -> blue JPEG frames and green still PNG in the open stock camera app", async () => {
    const feedDir = await mkdtemp(join(tmpdir(), "serve-emu-live-cam-it-"));
    const registry = createCameraEngineRegistry({ feedRoot: () => feedDir });
    try {
      expect(await readCameraMode(TEST_SERIAL)).toBe("environment");

      // Wake screen & launch stock Camera app.
      await adbText(TEST_SERIAL, ["shell", "input", "keyevent", "KEYCODE_WAKEUP"]);
      await adbText(TEST_SERIAL, ["shell", "wm", "dismiss-keyguard"]).catch(() => {});
      await adbText(TEST_SERIAL, [
        "shell",
        "am",
        "start",
        "-a",
        "android.media.action.STILL_IMAGE_CAMERA",
      ]);
      await dismissCameraFirstRunDialogs(TEST_SERIAL);
      await waitForCameraOpen(TEST_SERIAL);
      await Bun.sleep(800);

      const ownerErrors: string[] = [];
      const engine = registry.getOrCreate(TEST_SERIAL, {
        listeners: {
          onOwnerError: (_ownerId, code, message) => ownerErrors.push(`${code}: ${message}`),
        },
      });
      await engine.start("integration-test");

      const redJpeg = await solidJpeg(1280, 960, [230, 20, 20]);
      const blueJpeg = await solidJpeg(1280, 960, [20, 20, 230]);

      // Send red frame and verify preview turns red.
      engine.submitFrame("integration-test", redJpeg);
      await engine.whenIdle();
      expect(ownerErrors).toEqual([]);
      await Bun.sleep(600);
      const redSample = await sampleCenterPreviewRgb(TEST_SERIAL);
      expect(redSample.r).toBeGreaterThan(redSample.g + 60);
      expect(redSample.r).toBeGreaterThan(redSample.b + 60);

      // Send blue frame without reopening camera and verify preview turns blue.
      await Bun.sleep(100);
      engine.submitFrame("integration-test", blueJpeg);
      await engine.whenIdle();
      expect(ownerErrors).toEqual([]);
      await Bun.sleep(600);
      const blueSample = await sampleCenterPreviewRgb(TEST_SERIAL);
      expect(blueSample.b).toBeGreaterThan(blueSample.r + 60);
      expect(blueSample.b).toBeGreaterThan(blueSample.g + 60);

      // Still-image PNG path through the engine in environment mode -> green!
      const greenPng = solidPng(320, 240, [20, 220, 20]);
      await setCameraImage(TEST_SERIAL, "back", greenPng, {
        mode: "environment",
        registry,
      });
      await Bun.sleep(600);
      const greenSample = await sampleCenterPreviewRgb(TEST_SERIAL);
      expect(greenSample.g).toBeGreaterThan(greenSample.r + 60);
      expect(greenSample.g).toBeGreaterThan(greenSample.b + 60);

      await engine.stop();
    } finally {
      await registry.disposeAll();
      await rm(feedDir, { recursive: true, force: true });
    }
  }, 60_000);
});

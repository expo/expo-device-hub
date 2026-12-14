import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EmulatorAudioCapture } from "../src/emulator-audio.ts";
import {
  buildToneDex,
  E2E_SERIAL,
  playTone,
  prepareAudioDevice,
  tapCenter,
} from "./fixtures/android-device.ts";
import { dominantFrequency, windowPeaks } from "./fixtures/audio.ts";
import { decodeOggOpus, oggOpusFile } from "./fixtures/opus.ts";

const WINDOW_SAMPLES = 4_800; // 100 ms at 48 kHz

// Needs a booted emulator (start it with -no-audio, as Device Hub does), adb, a JDK, the
// Android SDK build-tools, and ffmpeg with libopus. Set SERVE_EMU_AUDIO_E2E_SERIAL to its
// serial; the Android audio EAS workflow does. Without it this test is skipped.
describe.skipIf(!E2E_SERIAL)("emulator audio capture on a real emulator", () => {
  test("captures app audio and a system click as about one Opus packet per 20 ms", async () => {
    const serial = E2E_SERIAL!;
    const workDir = await mkdtemp(join(tmpdir(), "serve-emu-audio-e2e-"));
    const capture = new EmulatorAudioCapture({ serial });
    try {
      await prepareAudioDevice(serial, buildToneDex(workDir));
      await Bun.sleep(1_500);

      const packets: Buffer[] = [];
      const startedAt = performance.now();
      const unsubscribe = capture.subscribe((packet) => packets.push(packet));
      await Bun.sleep(1_000);
      await playTone(serial, 1_000, 1_500);
      await Bun.sleep(1_000);
      await tapCenter(serial);
      await Bun.sleep(1_500);
      unsubscribe();
      const elapsedMs = performance.now() - startedAt;
      const snapshot = capture.snapshot();
      console.log(`audio e2e: ${packets.length} packets in ${Math.round(elapsedMs)} ms`, snapshot);

      expect(snapshot.lastError).toBeNull();
      // One packet every 20 ms, also in silence; ffmpeg holds a few at the stop. While sound
      // plays, the emulator's clock sets the rate, and capture lets it lead the host clock by
      // up to 20 frames (400 ms).
      expect(packets.length).toBeGreaterThan((elapsedMs / 20) * 0.9);
      expect(packets.length).toBeLessThanOrEqual(Math.ceil(elapsedMs / 20) + 20);

      const samples = decodeOggOpus(oggOpusFile(packets));
      const peaks = windowPeaks(samples, WINDOW_SAMPLES);
      const loudest = Math.max(...peaks);
      expect(loudest).toBeGreaterThan(1_000);
      const loud = peaks.flatMap((peak, index) => (peak > loudest / 2 ? [index] : []));
      console.log(`audio e2e: 100 ms window peaks ${peaks.join(",")}`);

      // Silence before the tone still decodes as audio.
      expect(loud[0]!).toBeGreaterThanOrEqual(5);
      expect(Math.max(...peaks.slice(0, 5))).toBeLessThan(100);
      // The 1.5 s tone. A loaded host can make the emulator drop a few hundred ms of it, so
      // count loud windows instead of asking for one unbroken run.
      expect(loud.length).toBeGreaterThanOrEqual(10);
      expect(loud.length).toBeLessThanOrEqual(17);
      expect(loud.at(-1)! - loud[0]!).toBeLessThan(25);
      // Its frequency, from the middle of the longest unbroken run.
      let runStart = loud[0]!;
      let best = { start: runStart, length: 1 };
      for (let index = 1; index < loud.length; index++) {
        if (loud[index] !== loud[index - 1]! + 1) runStart = loud[index]!;
        const length = loud[index]! - runStart + 1;
        if (length > best.length) best = { start: runStart, length };
      }
      expect(best.length).toBeGreaterThanOrEqual(3);
      const middle = (best.start + 1) * WINDOW_SAMPLES;
      expect(dominantFrequency(samples.subarray(middle, middle + WINDOW_SAMPLES))).toBe(1_000);
      // The system click, after the tone and its fade.
      const afterTone = peaks.slice(loud.at(-1)! + 5);
      expect(Math.max(...afterTone)).toBeGreaterThan(100);
    } finally {
      capture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  }, 60_000);
});

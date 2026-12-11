import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EmulatorGrpcClient,
  ensureEmulatorGrpcEndpoint,
  type EmulatorAudioPacket,
} from "../src/emulator-grpc.ts";
import {
  buildToneDex,
  E2E_SERIAL,
  playTone,
  prepareAudioDevice,
  tapCenter,
} from "./fixtures/android-device.ts";
import { dominantFrequency, windowPeaks } from "./fixtures/audio.ts";

const WINDOW_SAMPLES = 4_800; // 100 ms at 48 kHz

// Needs a booted emulator (start it with -no-audio, as Device Hub does), adb, a JDK, and the
// Android SDK build-tools. Set SERVE_EMU_AUDIO_E2E_SERIAL to its serial; the Android audio
// EAS workflow does. Without it this test is skipped.
describe.skipIf(!E2E_SERIAL)("streamAudio on a real emulator", () => {
  test("reads app audio and a system click as 48 kHz stereo 16-bit PCM", async () => {
    const serial = E2E_SERIAL!;
    const workDir = await mkdtemp(join(tmpdir(), "serve-emu-stream-audio-e2e-"));
    const abort = new AbortController();
    let client: EmulatorGrpcClient | null = null;
    try {
      await prepareAudioDevice(serial, buildToneDex(workDir));
      await Bun.sleep(1_500);
      // The authenticated endpoint that serve-emu uses for every gRPC call, not -grpc.
      const endpoint = await ensureEmulatorGrpcEndpoint(serial, abort.signal);
      client = new EmulatorGrpcClient(endpoint);
      const packets: EmulatorAudioPacket[] = [];
      const call = client.streamAudio(
        { samplingRate: 48_000, channels: "stereo", sampleFormat: "s16" },
        (packet) => packets.push(packet),
        abort.signal,
      );
      await Bun.sleep(500);
      await playTone(serial, 1_000, 1_500);
      await Bun.sleep(1_000);
      await tapCenter(serial);
      await Bun.sleep(1_500);
      abort.abort();
      await call;

      expect(packets.length).toBeGreaterThan(0);
      for (const packet of packets) {
        expect(packet.format).toEqual({
          samplingRate: 48_000,
          channels: "stereo",
          sampleFormat: "s16",
        });
        expect(packet.audio.length % 4).toBe(0);
        expect(packet.timestampUs).toBeGreaterThan(0n);
      }
      const pcm = Buffer.concat(packets.map((packet) => packet.audio));
      const left = new Int16Array(pcm.length / 4);
      for (let index = 0; index < left.length; index++) left[index] = pcm.readInt16LE(index * 4);
      const peaks = windowPeaks(left, WINDOW_SAMPLES);
      console.log(`streamAudio e2e: ${packets.length} packets, peaks ${peaks.join(",")}`);

      const loudest = Math.max(...peaks);
      expect(loudest).toBeGreaterThan(1_000);
      const loud = peaks.flatMap((peak, index) => (peak > loudest / 2 ? [index] : []));
      // The 1.5 s tone. A loaded host can make the emulator drop part of it.
      expect(loud.length).toBeGreaterThanOrEqual(10);
      expect(loud.length).toBeLessThanOrEqual(17);
      const middle = (loud[Math.floor(loud.length / 2)]! - 1) * WINDOW_SAMPLES;
      expect(dominantFrequency(left.subarray(middle, middle + 3 * WINDOW_SAMPLES))).toBe(1_000);
      // The system click, after the tone and its fade.
      expect(Math.max(...peaks.slice(loud.at(-1)! + 5))).toBeGreaterThan(100);
    } finally {
      abort.abort();
      client?.close();
      await rm(workDir, { recursive: true, force: true });
    }
  }, 60_000);
});

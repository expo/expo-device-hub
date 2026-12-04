import { afterAll, describe, expect, test } from "bun:test";
import { decodeWav, type MicPcm } from "../src/mic-audio.ts";
import { MicInjector, MicInjectors } from "../src/mic-injector.ts";
import { handleMicrophoneRequest } from "../src/microphone.ts";
import { parseMicrophoneStatusResponse } from "../src/shared/api-contracts.ts";

/**
 * Device-backed microphone checks. They run only when `SERVE_EMU_TEST_SERIAL` names a booted
 * emulator, for example `SERVE_EMU_TEST_SERIAL=emulator-5554 bun test microphone.e2e`.
 *
 * The test records inside the guest with `tinycap` (as root through `su 0`, which requires a
 * `userdebug` / Google APIs image rather than a production Google Play image), reading the
 * capture PCM device directly. That capture opens the emulator's audio input, but it does not
 * show in `dumpsys media.audio_policy`, so the test tells the injector when it records instead
 * of using the real recording detection.
 */
const SERIAL = process.env.SERVE_EMU_TEST_SERIAL;
const ADB = process.env.ADB ?? "adb";
const DEVICE_WAV = "/data/local/tmp/serve-emu-mic-e2e.wav";
const RATE = 44_100;
const TIMEOUT_MS = 120_000;
/** Margin for `adb shell su 0 tinycap` to open the guest PCM capture device before injection. */
const TINYCAP_READY_MS = 400;

let capturing = false;
const injectors = new MicInjectors(
  (serial) => new MicInjector(serial, { isRecording: async () => capturing }),
);

async function adb(args: string[]): Promise<Buffer> {
  const proc = Bun.spawn([ADB, "-s", SERIAL!, ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`adb ${args.join(" ")} failed (${code}): ${stderr.trim()}`);
  return Buffer.from(stdout);
}

/** Runs `tinycap` for `seconds` while running `during` only after capture has opened. */
async function runCapture(seconds: number, during?: () => Promise<void>): Promise<void> {
  const proc = Bun.spawn(
    [
      ADB,
      "-s",
      SERIAL!,
      "shell",
      "su",
      "0",
      "tinycap",
      DEVICE_WAV,
      "-c",
      "1",
      "-r",
      String(RATE),
      "-b",
      "16",
      "-T",
      String(seconds),
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const done = Promise.all([new Response(proc.stderr).text(), proc.exited]);
  await Bun.sleep(TINYCAP_READY_MS);
  capturing = true;
  let duringError: unknown = null;
  try {
    await during?.();
  } catch (error) {
    duringError = error;
    proc.kill();
  } finally {
    const [stderr, code] = await done.catch(() => ["", 1] as const);
    capturing = false;
    if (duringError) throw duringError;
    if (code !== 0) throw new Error(`tinycap failed (${code}): ${stderr.trim()}`);
  }
}

/** Records `seconds` of the guest microphone. `during` runs while the capture is open. */
async function record(seconds: number, during?: () => Promise<void>): Promise<MicPcm> {
  await runCapture(seconds, during);
  return decodeWav(await adb(["exec-out", "su", "0", "cat", DEVICE_WAV]));
}

function toFloat(pcm: MicPcm, fromMs: number, toMs: number): Float64Array {
  const start = Math.floor((fromMs / 1_000) * RATE);
  const end = Math.min(pcm.length / 2, Math.floor((toMs / 1_000) * RATE));
  const out = new Float64Array(Math.max(0, end - start));
  for (let index = 0; index < out.length; index++) {
    out[index] = pcm.readInt16LE((start + index) * 2) / 32_768;
  }
  return out;
}

function rms(samples: Float64Array): number {
  let sum = 0;
  for (const value of samples) sum += value * value;
  return Math.sqrt(sum / Math.max(1, samples.length));
}

/** Goertzel power at one frequency. */
function power(samples: Float64Array, frequency: number): number {
  const coefficient = 2 * Math.cos((2 * Math.PI * frequency) / RATE);
  let previous = 0;
  let beforePrevious = 0;
  for (const value of samples) {
    const next = value + coefficient * previous - beforePrevious;
    beforePrevious = previous;
    previous = next;
  }
  return (
    previous * previous + beforePrevious * beforePrevious - coefficient * previous * beforePrevious
  );
}

/** The strongest frequency between 100 Hz and 4 kHz, in 10 Hz steps. */
function dominantFrequency(samples: Float64Array): number {
  let best = 0;
  let bestPower = -1;
  for (let frequency = 100; frequency <= 4_000; frequency += 10) {
    const value = power(samples, frequency);
    if (value > bestPower) {
      best = frequency;
      bestPower = value;
    }
  }
  return best;
}

function tone(frequency: number, sampleRate: number, start: number, count: number): Buffer {
  const out = Buffer.alloc(count * 2);
  for (let index = 0; index < count; index++) {
    const value = 0.5 * Math.sin((2 * Math.PI * frequency * (start + index)) / sampleRate);
    out.writeInt16LE(Math.round(value * 32_767), index * 2);
  }
  return out;
}

function wav(pcm: Buffer, sampleRate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

async function send(method: string, path: string, body?: Uint8Array) {
  const url = new URL(`http://host.test${path}`);
  const response = await handleMicrophoneRequest(
    new Request(url, { method, body: body ? Buffer.from(body) : undefined }),
    url,
    { serial: SERIAL!, injectors },
  );
  expect(response!.status).toBe(200);
  return parseMicrophoneStatusResponse(await response!.json()).microphone;
}

/** The part of a recording that holds sound, so the start-up delay does not count. */
function audible(pcm: MicPcm): { startMs: number; samples: Float64Array } {
  const windowMs = 20;
  for (
    let startMs = 0;
    startMs + windowMs <= (pcm.length / 2 / RATE) * 1_000;
    startMs += windowMs
  ) {
    if (rms(toFloat(pcm, startMs, startMs + windowMs)) > 0.02) {
      return { startMs, samples: toFloat(pcm, startMs, startMs + 500) };
    }
  }
  throw new Error("the recording is silent");
}

describe.skipIf(!SERIAL)(`microphone on a real emulator (${SERIAL ?? "unset"})`, () => {
  afterAll(async () => {
    if (!SERIAL) return;
    // LLP 0026 (Android rule 3): end the call only while the guest records, or later calls
    // record silence until the emulator restarts.
    await runCapture(2, () => injectors.disposeAll()).catch(() => injectors.disposeAll());
    await adb(["shell", "su", "0", "rm", "-f", DEVICE_WAV]).catch(() => {});
  });

  test(
    "plays a one-shot clip, goes silent at its end, and replays it",
    async () => {
      const clip = wav(tone(440, RATE, 0, RATE), RATE);
      const played = await send("POST", "/api/microphone/audio?label=e2e-tone", clip);
      expect(played.source).toMatchObject({ kind: "audio", loop: false, finished: false });

      const first = await record(4);
      const heard = audible(first);
      expect(Math.abs(dominantFrequency(heard.samples) - 440)).toBeLessThanOrEqual(10);
      // One second of clip, then silence until the capture ends.
      const tail = toFloat(first, heard.startMs + 1_300, heard.startMs + 1_800);
      expect(tail.length).toBeGreaterThan(0);
      expect(rms(tail)).toBeLessThan(0.01);
      expect((await send("GET", "/api/microphone")).source).toMatchObject({ finished: true });

      const replayed = await send("POST", "/api/microphone/replay");
      expect(replayed.source).toMatchObject({ positionMs: 0, finished: false });
      const second = await record(3);
      expect(Math.abs(dominantFrequency(audible(second).samples) - 440)).toBeLessThanOrEqual(10);
    },
    TIMEOUT_MS,
  );

  test(
    "streams 48 kHz live PCM into the microphone",
    async () => {
      const injector = injectors.get(SERIAL!);
      const { streamId } = injector.startStream({ sampleRate: 48_000, label: "e2e-live" });
      const chunkSamples = 960;
      let chunk = 0;
      const recording = await record(3, async () => {
        const startedAt = performance.now();
        while (performance.now() - startedAt < 2_800) {
          injector.pushStreamPcm(
            streamId,
            tone(1_000, 48_000, chunk * chunkSamples, chunkSamples),
            48_000,
          );
          chunk++;
          const nextAt = startedAt + chunk * 20;
          await Bun.sleep(Math.max(0, nextAt - performance.now()));
        }
      });
      expect(Math.abs(dominantFrequency(audible(recording).samples) - 1_000)).toBeLessThanOrEqual(
        10,
      );
      injector.endStream(streamId);
      expect(injector.status().source).toEqual({ kind: "silence" });
    },
    TIMEOUT_MS,
  );
});

import { describe, expect, test } from "bun:test";
import { MIC_BYTES_PER_SECOND } from "../src/mic-audio.ts";
import {
  DEFAULT_MAX_BUFFER_MS,
  MAX_STREAM_SAMPLE_RATE,
  MicJitterBuffer,
  MIN_STREAM_SAMPLE_RATE,
} from "../src/mic-jitter-buffer.ts";

function pcm16(values: readonly number[]): Buffer {
  const out = Buffer.alloc(values.length * 2);
  values.forEach((value, index) => out.writeInt16LE(value, index * 2));
  return out;
}

function samples(buffer: Buffer): number[] {
  const out: number[] = [];
  for (let offset = 0; offset + 1 < buffer.length; offset += 2)
    out.push(buffer.readInt16LE(offset));
  return out;
}

/** `count` samples of a sine wave, starting at sample `start` of an endless tone. */
function sine(
  frequency: number,
  sampleRate: number,
  amplitude: number,
  start: number,
  count: number,
): Buffer {
  const out = Buffer.alloc(count * 2);
  for (let index = 0; index < count; index++) {
    const value = amplitude * Math.sin((2 * Math.PI * frequency * (start + index)) / sampleRate);
    out.writeInt16LE(Math.round(value), index * 2);
  }
  return out;
}

/** Pushes a tone in fixed chunks and drains the buffer after each one. */
function streamTone(options: {
  frequency: number;
  inputRate: number;
  chunkMs: number;
  totalMs: number;
  amplitude: number;
}): number[] {
  const buffer = new MicJitterBuffer({ sampleRate: options.inputRate });
  const chunkSamples = (options.inputRate * options.chunkMs) / 1_000;
  const chunks = options.totalMs / options.chunkMs;
  const out: number[] = [];
  for (let chunk = 0; chunk < chunks; chunk++) {
    buffer.push(
      sine(
        options.frequency,
        options.inputRate,
        options.amplitude,
        chunk * chunkSamples,
        chunkSamples,
      ),
      options.inputRate,
    );
    out.push(...samples(buffer.readPacket(buffer.bufferedBytes)));
  }
  expect(buffer.droppedBytes).toBe(0);
  return out;
}

/** The largest gap between the output and the ideal tone at 44.1 kHz, after -6 dB. */
function worstError(out: number[], frequency: number, amplitude: number): number {
  let worst = 0;
  out.forEach((value, index) => {
    const ideal = (amplitude / 2) * Math.sin((2 * Math.PI * frequency * index) / 44_100);
    worst = Math.max(worst, Math.abs(value - ideal));
  });
  return worst;
}

describe("MicJitterBuffer", () => {
  test("passes 44.1 kHz audio through at -6 dB", () => {
    const buffer = new MicJitterBuffer();
    expect(buffer.sampleRate).toBe(44_100);
    buffer.push(pcm16([1_000, -1_000, 3, -3, 32_767, -32_768]), 44_100);
    expect(buffer.bufferedBytes).toBe(12);
    expect(buffer.bufferedMs).toBeCloseTo((6 / 44_100) * 1_000, 6);
    expect(samples(buffer.readPacket(12))).toEqual([500, -500, 1, -1, 16_383, -16_384]);
    expect(buffer.bufferedBytes).toBe(0);
  });

  test("resamples 48 kHz in 20 ms chunks to a continuous 44.1 kHz tone", () => {
    const out = streamTone({
      frequency: 1_000,
      inputRate: 48_000,
      chunkMs: 20,
      totalMs: 1_000,
      amplitude: 16_000,
    });
    // One second in gives one second out, with no drift across 50 chunk boundaries.
    expect(Math.abs(out.length - 44_100)).toBeLessThanOrEqual(1);
    // Linear interpolation of a 1 kHz tone at 48 kHz stays within ~17 of the ideal curve.
    // A dropped, repeated, or restarted sample at a chunk boundary would be off by hundreds.
    expect(worstError(out, 1_000, 16_000)).toBeLessThan(40);
  });

  test("resamples 16 kHz in 10 ms chunks up to a continuous 44.1 kHz tone", () => {
    const out = streamTone({
      frequency: 440,
      inputRate: 16_000,
      chunkMs: 10,
      totalMs: 500,
      amplitude: 20_000,
    });
    // Interpolation waits for the next input sample, so the output trails by less than one
    // input sample (about 2.8 output samples at 16 kHz), and never by more.
    expect(22_050 - out.length).toBeGreaterThanOrEqual(0);
    expect(22_050 - out.length).toBeLessThanOrEqual(Math.ceil(44_100 / 16_000));
    expect(worstError(out, 440, 20_000)).toBeLessThan(40);
  });

  test("drops a trailing odd byte and keeps the next chunk aligned", () => {
    const buffer = new MicJitterBuffer();
    const odd = Buffer.concat([pcm16([200, -200]), Buffer.from([0x7f])]);
    buffer.push(odd, 44_100);
    expect(buffer.bufferedBytes).toBe(4);
    buffer.push(pcm16([400]), 44_100);
    buffer.push(Buffer.from([0x01]), 44_100);
    expect(samples(buffer.readPacket(6))).toEqual([100, -100, 200]);
  });

  test("pads an underrun with silence and never skips ahead", () => {
    const buffer = new MicJitterBuffer();
    buffer.push(pcm16([100, 200, 300]), 44_100);
    const packet = buffer.readPacket(10);
    expect(packet.length).toBe(10);
    expect(samples(packet)).toEqual([50, 100, 150, 0, 0]);
    expect(samples(buffer.readPacket(4))).toEqual([0, 0]);

    // Audio that arrives after an underrun plays from its start.
    buffer.push(pcm16([20, 40]), 44_100);
    expect(samples(buffer.readPacket(6))).toEqual([10, 20, 0]);
  });

  test("sheds the oldest audio on overrun and counts what it dropped", () => {
    // 10 ms holds 441 samples.
    const buffer = new MicJitterBuffer({ maxBufferMs: 10 });
    buffer.push(pcm16(new Array(300).fill(2)), 44_100);
    buffer.push(pcm16(new Array(300).fill(4)), 44_100);
    expect(buffer.bufferedBytes).toBe(882);
    expect(buffer.droppedBytes).toBe(318);
    expect(buffer.droppedMs).toBeCloseTo((318 / MIC_BYTES_PER_SECOND) * 1_000, 6);
    const out = samples(buffer.readPacket(882));
    expect(out.slice(0, 141).every((value) => value === 1)).toBe(true);
    expect(out.slice(141).every((value) => value === 2)).toBe(true);

    // One chunk larger than the whole buffer keeps only its newest audio.
    const ramp = Array.from({ length: 1_000 }, (_, index) => index * 2);
    buffer.push(pcm16(ramp), 44_100);
    expect(buffer.bufferedBytes).toBe(882);
    expect(buffer.droppedBytes).toBe(318 + (1_000 - 441) * 2);
    const kept = samples(buffer.readPacket(882));
    expect(kept[0]).toBe(559);
    expect(kept.at(-1)).toBe(999);
  });

  test("bounds the buffer at 240 ms by default", () => {
    expect(DEFAULT_MAX_BUFFER_MS).toBe(240);
    const buffer = new MicJitterBuffer();
    buffer.push(Buffer.alloc(MIC_BYTES_PER_SECOND), 44_100);
    expect(buffer.bufferedMs).toBeCloseTo(240, 0);
    expect(buffer.droppedMs).toBeCloseTo(760, 0);
  });

  test("clear empties the queue without counting a drop", () => {
    const buffer = new MicJitterBuffer({ sampleRate: 48_000 });
    buffer.push(sine(1_000, 48_000, 8_000, 0, 960), 48_000);
    expect(buffer.bufferedBytes).toBeGreaterThan(0);
    buffer.clear();
    expect(buffer.bufferedBytes).toBe(0);
    expect(buffer.bufferedMs).toBe(0);
    expect(buffer.droppedBytes).toBe(0);
    expect(buffer.readPacket(8).every((byte) => byte === 0)).toBe(true);
  });

  test("tracks the input sample rate", () => {
    const buffer = new MicJitterBuffer({ sampleRate: 48_000 });
    expect(buffer.sampleRate).toBe(48_000);
    buffer.push(pcm16([0, 0, 0, 0]), 16_000);
    expect(buffer.sampleRate).toBe(16_000);
  });

  test("rejects sample rates it cannot stream", () => {
    for (const rate of [
      MIN_STREAM_SAMPLE_RATE - 1,
      MAX_STREAM_SAMPLE_RATE + 1,
      0,
      -44_100,
      44_100.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      expect(() => new MicJitterBuffer({ sampleRate: rate })).toThrow(RangeError);
      expect(() => new MicJitterBuffer().push(pcm16([1]), rate)).toThrow(RangeError);
      expect(() => new MicJitterBuffer().setSampleRate(rate)).toThrow(RangeError);
    }
    for (const rate of [MIN_STREAM_SAMPLE_RATE, MAX_STREAM_SAMPLE_RATE]) {
      expect(new MicJitterBuffer({ sampleRate: rate }).sampleRate).toBe(rate);
    }
    expect(() => new MicJitterBuffer({ maxBufferMs: 0 })).toThrow(RangeError);
  });

  test("rejects odd or negative packetBytes in readPacket", () => {
    const buffer = new MicJitterBuffer();
    for (const bad of [-2, -1, 1, 3, 2.5, Number.NaN]) {
      expect(() => buffer.readPacket(bad)).toThrow(RangeError);
    }
    expect(buffer.readPacket(0).length).toBe(0);
  });

  test("handles mid-stream rate switches, tiny chunks, wrap-around overrun, and extreme values", () => {
    // Mid-stream rate switch with non-zero audio: 48 kHz -> 16 kHz -> 44.1 kHz
    const switched = new MicJitterBuffer({ sampleRate: 48_000 });
    switched.push(pcm16([10_000, 10_000, 10_000, 10_000]), 48_000);
    switched.push(pcm16([-20_000, -20_000, -20_000, -20_000]), 16_000);
    switched.push(pcm16([32_767, -32_768]), 44_100);
    const switchedOut = samples(switched.readPacket(switched.bufferedBytes));
    expect(switchedOut.slice(-2)).toEqual([16_383, -16_384]);

    // 1-sample (2-byte) and 3-byte odd chunks at extreme downsampling (192 kHz) and upsampling (8 kHz)
    for (const rate of [192_000, 8_000]) {
      const tiny = new MicJitterBuffer({ sampleRate: rate });
      for (let i = 0; i < 40; i++) {
        tiny.push(Buffer.concat([pcm16([12_000]), Buffer.from([0xff])]), rate);
      }
      const tinyOut = samples(tiny.readPacket(tiny.bufferedBytes));
      expect(tinyOut.length).toBeGreaterThan(0);
      expect(tinyOut.every((v) => v === 6_000)).toBe(true);
    }

    // Wrap-around overrun when #head > 0 and oversized chunk when ring is non-empty
    const ring = new MicJitterBuffer({ maxBufferMs: 10 }); // 441 samples = 882 bytes
    ring.push(pcm16(new Array(300).fill(10)), 44_100);
    expect(ring.readPacket(400).length).toBe(400); // advances #head to 400, leaves 100 samples
    ring.push(pcm16(new Array(400).fill(20)), 44_100); // wraps & overflows by 59 samples
    expect(ring.bufferedBytes).toBe(882);
    expect(ring.droppedBytes).toBe(59 * 2);
    // Oversized chunk arriving while ring is non-empty drops both existing and excess bytes.
    ring.push(pcm16(Array.from({ length: 600 }, (_, i) => i * 2)), 44_100);
    expect(ring.bufferedBytes).toBe(882);
    expect(ring.droppedBytes).toBe(59 * 2 + 882 + (600 - 441) * 2);
    const finalOut = samples(ring.readPacket(882));
    expect(finalOut[0]).toBe(159);
    expect(finalOut.at(-1)).toBe(599);

    // Extreme values during resampling stay within [-16384, 16383]
    const extreme = new MicJitterBuffer({ sampleRate: 48_000 });
    extreme.push(pcm16([-32_768, 32_767, -32_768, 32_767]), 48_000);
    const extremeOut = samples(extreme.readPacket(extreme.bufferedBytes));
    expect(extremeOut.every((v) => v >= -16_384 && v <= 16_383)).toBe(true);
  });
});

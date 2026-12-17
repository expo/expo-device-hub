import { MIC_BYTES_PER_SECOND, MIC_FORMAT } from "./mic-audio.ts";

/** The lowest input rate a live stream can use. */
export const MIN_STREAM_SAMPLE_RATE = 8_000;
/** The highest input rate a live stream can use. */
export const MAX_STREAM_SAMPLE_RATE = 192_000;
/** The most live audio the buffer holds before it sheds the oldest audio. */
export const DEFAULT_MAX_BUFFER_MS = 240;

const OUTPUT_RATE = MIC_FORMAT.samplingRate;
const BYTES_PER_SAMPLE = 2;

/** Throws a `RangeError` for a rate that is not a whole number of Hz in the supported range. */
export function assertStreamSampleRate(sampleRate: number): void {
  if (
    !Number.isInteger(sampleRate) ||
    sampleRate < MIN_STREAM_SAMPLE_RATE ||
    sampleRate > MAX_STREAM_SAMPLE_RATE
  ) {
    throw new RangeError(
      `sample rate must be a whole number from ${MIN_STREAM_SAMPLE_RATE} to ${MAX_STREAM_SAMPLE_RATE} Hz`,
    );
  }
}

/** −6 dB, the same rule as `attenuateMonoPcmForEmulator` (LLP 0026, Android). */
function attenuate(sample: number): number {
  return Math.trunc(sample / 2);
}

/**
 * A bounded queue of live microphone audio, ready for the emulator.
 *
 * It takes mono signed 16-bit little-endian PCM chunks at any rate from
 * {@link MIN_STREAM_SAMPLE_RATE} to {@link MAX_STREAM_SAMPLE_RATE}, converts them to
 * {@link MIC_FORMAT}'s rate, and halves each sample for QEMU. The resampler keeps its phase and
 * the last input sample from one chunk to the next, so chunk boundaries add no clicks or drift.
 *
 * - Overrun: when a push would pass the limit, the oldest audio goes first.
 * - Underrun: {@link readPacket} pads with silence and never skips ahead.
 */
export class MicJitterBuffer {
  readonly #ring: Buffer;
  #head = 0;
  #length = 0;
  #sampleRate: number;
  #droppedBytes = 0;
  /** The last input sample of the previous chunk, or null at the start of the stream. */
  #previous: number | null = null;
  /** The position of the next output sample, in input samples after {@link #previous}. */
  #phase = 0;

  constructor(options: { sampleRate?: number; maxBufferMs?: number } = {}) {
    const sampleRate = options.sampleRate ?? OUTPUT_RATE;
    assertStreamSampleRate(sampleRate);
    const maxBufferMs = options.maxBufferMs ?? DEFAULT_MAX_BUFFER_MS;
    const capacitySamples = Math.round((maxBufferMs * OUTPUT_RATE) / 1_000);
    if (!Number.isFinite(maxBufferMs) || capacitySamples < 1) {
      throw new RangeError("maxBufferMs must hold at least one sample");
    }
    this.#ring = Buffer.alloc(capacitySamples * BYTES_PER_SAMPLE);
    this.#sampleRate = sampleRate;
  }

  /** The input rate of the last chunk, or of the constructor when nothing was pushed. */
  get sampleRate(): number {
    return this.#sampleRate;
  }

  get bufferedBytes(): number {
    return this.#length;
  }

  get bufferedMs(): number {
    return (this.#length / MIC_BYTES_PER_SECOND) * 1_000;
  }

  /** Audio shed on overrun, in output bytes. A {@link clear} does not count. */
  get droppedBytes(): number {
    return this.#droppedBytes;
  }

  get droppedMs(): number {
    return (this.#droppedBytes / MIC_BYTES_PER_SECOND) * 1_000;
  }

  /** Updates the input rate, validating it and resetting the resampler on change. */
  setSampleRate(sampleRate: number): void {
    assertStreamSampleRate(sampleRate);
    if (sampleRate !== this.#sampleRate) {
      // A new rate is a new signal. Do not interpolate across the change.
      this.#resetResampler();
      this.#sampleRate = sampleRate;
    }
  }

  /** Adds one chunk. A trailing odd byte is dropped, so the queue stays sample aligned. */
  push(pcm: Uint8Array, sampleRate: number = this.#sampleRate): void {
    this.setSampleRate(sampleRate);
    const view = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const count = Math.floor(view.length / BYTES_PER_SAMPLE);
    if (count === 0) return;
    this.#write(
      sampleRate === OUTPUT_RATE ? this.#passthrough(view, count) : this.#resample(view, count),
    );
  }

  /** Returns exactly `packetBytes` (an even, non-negative byte count), padded with silence. */
  readPacket(packetBytes: number): Buffer {
    if (!Number.isInteger(packetBytes) || packetBytes < 0 || packetBytes % BYTES_PER_SAMPLE !== 0) {
      throw new RangeError("packetBytes must be a non-negative even integer");
    }
    const packet = Buffer.alloc(packetBytes);
    let filled = 0;
    while (filled < packetBytes && this.#length > 0) {
      const run = Math.min(packetBytes - filled, this.#length, this.#ring.length - this.#head);
      this.#ring.copy(packet, filled, this.#head, this.#head + run);
      filled += run;
      this.#head = (this.#head + run) % this.#ring.length;
      this.#length -= run;
    }
    return packet;
  }

  /** Drops all queued audio, for example while nothing records. */
  clear(): void {
    this.#head = 0;
    this.#length = 0;
    this.#resetResampler();
  }

  #resetResampler(): void {
    this.#previous = null;
    this.#phase = 0;
  }

  #passthrough(view: Buffer, count: number): Buffer {
    const out = Buffer.allocUnsafe(count * BYTES_PER_SAMPLE);
    for (let index = 0; index < count; index++) {
      out.writeInt16LE(attenuate(view.readInt16LE(index * BYTES_PER_SAMPLE)), index * 2);
    }
    return out;
  }

  /**
   * Streaming linear interpolation. Input index 0 is the last sample of the previous chunk, and
   * indexes 1 to `count` are this chunk. Output sample `k` of the stream sits at input time
   * `k * inputRate / outputRate`, so carrying the phase keeps every chunk on that grid.
   */
  #resample(view: Buffer, count: number): Buffer {
    const step = this.#sampleRate / OUTPUT_RATE;
    let first = 0;
    if (this.#previous === null) {
      this.#previous = view.readInt16LE(0);
      this.#phase = 0;
      first = 1;
    }
    const inputs = count - first;
    const at = (index: number) =>
      index === 0 ? this.#previous! : view.readInt16LE((first + index - 1) * BYTES_PER_SAMPLE);
    const capacity = Math.max(0, Math.floor((inputs - this.#phase) / step) + 2);
    const out = Buffer.allocUnsafe(capacity * BYTES_PER_SAMPLE);
    let written = 0;
    let phase = this.#phase;
    while (Math.floor(phase) + 1 <= inputs) {
      const index = Math.floor(phase);
      const fraction = phase - index;
      const value = at(index) + (at(index + 1) - at(index)) * fraction;
      out.writeInt16LE(attenuate(Math.round(value)), written * BYTES_PER_SAMPLE);
      written++;
      phase += step;
    }
    this.#previous = at(inputs);
    this.#phase = phase - inputs;
    return out.subarray(0, written * BYTES_PER_SAMPLE);
  }

  #write(bytes: Buffer): void {
    const capacity = this.#ring.length;
    let source = bytes;
    if (source.length > capacity) {
      // Only the newest audio of a chunk larger than the whole queue can stay.
      this.#droppedBytes += this.#length + source.length - capacity;
      source = source.subarray(source.length - capacity);
      this.#head = 0;
      this.#length = 0;
    }
    const overflow = this.#length + source.length - capacity;
    if (overflow > 0) {
      // Shed the oldest audio. Both sizes are even, so the queue stays sample aligned.
      this.#head = (this.#head + overflow) % capacity;
      this.#length -= overflow;
      this.#droppedBytes += overflow;
    }
    let tail = (this.#head + this.#length) % capacity;
    let offset = 0;
    while (offset < source.length) {
      const run = Math.min(source.length - offset, capacity - tail);
      source.copy(this.#ring, tail, offset, offset + run);
      offset += run;
      tail = (tail + run) % capacity;
    }
    this.#length += source.length;
  }
}

// The helper's stdout format (LLP 0032): interleaved float32 LE, 2 channels, 48 kHz,
// in chunks of exactly 480 frames (10 ms).
export const AUDIO_CHANNELS = 2;
export const AUDIO_FRAMES_PER_CHUNK = 480;
export const AUDIO_CHUNK_BYTES = AUDIO_FRAMES_PER_CHUNK * AUDIO_CHANNELS * 4;

/** 100 ms. A larger backlog means the event loop stalled; old audio only adds delay. */
export const MAX_QUEUED_AUDIO_CHUNKS = 10;

/**
 * Splits a byte stream into 10 ms chunks. Pipe reads can split or join chunks at any
 * byte. When more than `maxQueued` complete chunks wait, the oldest are dropped.
 */
export class PcmChunkReader {
  private partial = Buffer.alloc(AUDIO_CHUNK_BYTES);
  private partialLength = 0;
  private readonly queue: Buffer[] = [];
  private dropped = 0;

  constructor(private readonly maxQueued = MAX_QUEUED_AUDIO_CHUNKS) {
    if (!Number.isInteger(maxQueued) || maxQueued < 1) {
      throw new RangeError("maxQueued must be a positive integer");
    }
  }

  /** Chunks dropped because the reader fell behind. */
  get droppedChunks(): number {
    return this.dropped;
  }

  write(data: Uint8Array): void {
    let offset = 0;
    if (this.partialLength > 0) {
      const take = Math.min(AUDIO_CHUNK_BYTES - this.partialLength, data.length);
      this.partial.set(data.subarray(0, take), this.partialLength);
      this.partialLength += take;
      offset = take;
      if (this.partialLength < AUDIO_CHUNK_BYTES) return;
      this.enqueue(this.partial);
      this.partial = Buffer.alloc(AUDIO_CHUNK_BYTES);
      this.partialLength = 0;
    }
    while (data.length - offset >= AUDIO_CHUNK_BYTES) {
      this.enqueue(Buffer.from(data.subarray(offset, offset + AUDIO_CHUNK_BYTES)));
      offset += AUDIO_CHUNK_BYTES;
    }
    if (offset < data.length) {
      this.partial.set(data.subarray(offset), 0);
      this.partialLength = data.length - offset;
    }
  }

  /** Removes and returns every queued chunk, oldest first. */
  drain(): Buffer[] {
    return this.queue.splice(0, this.queue.length);
  }

  private enqueue(chunk: Buffer): void {
    this.queue.push(chunk);
    if (this.queue.length > this.maxQueued) {
      this.queue.shift();
      this.dropped += 1;
    }
  }
}

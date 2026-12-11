import { describe, expect, test } from "bun:test";

import { AUDIO_CHUNK_BYTES, PcmChunkReader } from "../audio-output/frames";

function chunk(marker: number): Buffer {
  return Buffer.alloc(AUDIO_CHUNK_BYTES, marker);
}

describe("PcmChunkReader", () => {
  test("a 10 ms chunk is 480 stereo float32 frames", () => {
    expect(AUDIO_CHUNK_BYTES).toBe(3_840);
  });

  test("rebuilds chunks from reads split at any byte", () => {
    const stream = Buffer.concat([chunk(1), chunk(2), chunk(3)]);
    for (const size of [1, 7, 1_000, 3_839, 3_841, 5_000]) {
      const reader = new PcmChunkReader(10);
      const out: Buffer[] = [];
      for (let offset = 0; offset < stream.length; offset += size) {
        reader.write(stream.subarray(offset, offset + size));
        out.push(...reader.drain());
      }
      expect(out.map((value) => value.length)).toEqual([3_840, 3_840, 3_840]);
      expect(out.map((value) => [value[0], value.at(-1)])).toEqual([
        [1, 1],
        [2, 2],
        [3, 3],
      ]);
    }
  });

  test("holds a partial chunk until the rest arrives", () => {
    const reader = new PcmChunkReader();
    reader.write(chunk(4).subarray(0, 100));
    expect(reader.drain()).toEqual([]);
    reader.write(chunk(4).subarray(100));
    expect(reader.drain()).toHaveLength(1);
  });

  test("drops the oldest chunks when more than the limit wait", () => {
    const reader = new PcmChunkReader(2);
    reader.write(Buffer.concat([chunk(1), chunk(2), chunk(3), chunk(4)]));
    expect(reader.drain().map((value) => value[0])).toEqual([3, 4]);
    expect(reader.droppedChunks).toBe(2);
  });

  test("returned chunks do not change when later data arrives", () => {
    const reader = new PcmChunkReader();
    reader.write(Buffer.concat([chunk(5), chunk(6).subarray(0, 10)]));
    const [first] = reader.drain();
    reader.write(chunk(7));
    expect(first!.every((byte) => byte === 5)).toBe(true);
  });

  test("rejects a queue limit below one", () => {
    expect(() => new PcmChunkReader(0)).toThrow(RangeError);
  });
});

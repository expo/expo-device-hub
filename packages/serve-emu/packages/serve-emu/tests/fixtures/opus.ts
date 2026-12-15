import { spawnSync } from "node:child_process";
import { resolveFfmpeg } from "../../src/h264-encoder.ts";

const CRC_TABLE = new Uint32Array(256).map((_, index) => {
  let value = index << 24;
  for (let bit = 0; bit < 8; bit++) {
    value = value & 0x80000000 ? (value << 1) ^ 0x04c11db7 : value << 1;
  }
  return value >>> 0;
});

function oggCrc(bytes: Buffer): number {
  let crc = 0;
  for (const byte of bytes) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]!) >>> 0;
  return crc;
}

/** One Ogg page that holds `packets`, laced as the Ogg spec says. */
export function oggPage(
  packets: Buffer[],
  options: { granule?: bigint; sequence?: number; flags?: number; continued?: boolean } = {},
): Buffer {
  const lacing: number[] = [];
  packets.forEach((packet, index) => {
    let remaining = packet.length;
    while (remaining >= 255) {
      lacing.push(255);
      remaining -= 255;
    }
    // A packet that continues on the next page ends with a 255 segment and no terminator.
    if (!(options.continued && index === packets.length - 1)) lacing.push(remaining);
  });
  const header = Buffer.alloc(27 + lacing.length);
  header.write("OggS", 0, "latin1");
  header[5] = options.flags ?? 0;
  header.writeBigUInt64LE(options.granule ?? 0n, 6);
  header.writeUInt32LE(1, 14);
  header.writeUInt32LE(options.sequence ?? 0, 18);
  header[26] = lacing.length;
  lacing.forEach((size, index) => (header[27 + index] = size));
  const page = Buffer.concat([header, ...packets]);
  page.writeUInt32LE(oggCrc(page), 22);
  return page;
}

/** A playable Ogg Opus file of 20 ms stereo packets, for ffmpeg to decode. */
export function oggOpusFile(packets: Buffer[]): Buffer {
  const head = Buffer.alloc(19);
  head.write("OpusHead", 0, "latin1");
  head[8] = 1;
  head[9] = 2;
  head.writeUInt32LE(48_000, 12);
  const tags = Buffer.concat([
    Buffer.from("OpusTags", "latin1"),
    Buffer.from([4, 0, 0, 0]),
    Buffer.from("test", "latin1"),
    Buffer.alloc(4),
  ]);
  const pages = [oggPage([head], { flags: 2 }), oggPage([tags], { sequence: 1 })];
  packets.forEach((packet, index) => {
    pages.push(
      oggPage([packet], {
        granule: BigInt((index + 1) * 960),
        sequence: index + 2,
        flags: index === packets.length - 1 ? 4 : 0,
      }),
    );
  });
  return Buffer.concat(pages);
}

/** Decodes Ogg Opus to 48 kHz s16le samples with ffmpeg: mono, or interleaved stereo. */
export function decodeOggOpus(ogg: Buffer, channels: 1 | 2 = 1): Int16Array {
  const result = spawnSync(
    resolveFfmpeg(),
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      "pipe:0",
      "-f",
      "s16le",
      "-ac",
      `${channels}`,
      "pipe:1",
    ],
    { input: ogg, maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.status !== 0) throw new Error(`ffmpeg decode failed: ${result.stderr}`);
  const bytes = result.stdout as Buffer;
  return new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.length / 2));
}

/** 20 ms frames of a stereo sine at `amplitude` (0 to 1), as s16le; the right channel can differ. */
export function sineFrames(
  frequency: number,
  frames: number,
  amplitude = 0.5,
  rightFrequency = frequency,
): Buffer[] {
  return Array.from({ length: frames }, (_, frameIndex) => {
    const frame = Buffer.alloc(3840);
    for (let sample = 0; sample < 960; sample++) {
      const time = (frameIndex * 960 + sample) / 48_000;
      const sine = (hz: number) =>
        Math.round(amplitude * 32767 * Math.sin(2 * Math.PI * hz * time));
      frame.writeInt16LE(sine(frequency), sample * 4);
      frame.writeInt16LE(sine(rightFrequency), sample * 4 + 2);
    }
    return frame;
  });
}

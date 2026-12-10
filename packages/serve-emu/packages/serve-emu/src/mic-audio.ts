import { mkdtemp, readFile, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AudioFormatRequest } from "./emulator-grpc.ts";
import { ExecError, execBuffer, execText } from "./exec.ts";
import { resolveFfmpeg } from "./h264-encoder.ts";

/**
 * The format of all microphone audio that serve-emu injects.
 * LLP 0026 (Android) — the guest records at 44.1 kHz; MODE_REAL_TIME needs our own pacing.
 */
export const MIC_FORMAT: AudioFormatRequest = {
  samplingRate: 44_100,
  channels: "mono",
  sampleFormat: "s16",
  mode: "realtime",
};
const MIC_BYTES_PER_FRAME = 2;
export const MIC_BYTES_PER_SECOND = MIC_FORMAT.samplingRate * MIC_BYTES_PER_FRAME;

/** The longest audio file that serve-emu decodes: 10 minutes, about 53 MB of PCM. */
const MAX_MIC_AUDIO_SECONDS = 600;
/** The largest audio file that serve-emu reads. */
const MAX_MIC_AUDIO_FILE_BYTES = 200 * 1024 * 1024;

const CONVERT_TIMEOUT_MS = 60_000;
/** ffmpeg runs with `-loglevel error`, so its stderr is short. */
const MAX_FFMPEG_STDERR_BYTES = 64 * 1024;
/** Room for WAV headers and metadata chunks around MAX_MIC_AUDIO_SECONDS of PCM. */
const MAX_AFCONVERT_WAV_HEADER_BYTES = 64 * 1024;
const AFCONVERT_SIZE_POLL_MS = 100;

/**
 * The ffmpeg demuxers that may read an audio file. An upload can be any bytes, and ffmpeg
 * picks the demuxer from the content. Without this list, an "audio" file that is an HLS
 * playlist or a concat list makes ffmpeg read the host files or URLs that it names.
 * `mov` also reads MP4 and M4A, and `asf` reads WMA; they follow no external references unless
 * asked to.
 */
export const MIC_FFMPEG_DEMUXERS = [
  "wav",
  "w64",
  "mp3",
  "aac",
  "mov",
  "flac",
  "ogg",
  "matroska",
  "caf",
  "aiff",
  "amr",
  "asf",
] as const;

/** The audio cannot be used: the caller's file is at fault, or no converter can read it. */
export class MicAudioError extends Error {
  readonly status = 400;

  constructor(message: string) {
    super(message);
    this.name = "MicAudioError";
  }
}

/** Mono, signed 16-bit little-endian PCM at {@link MIC_FORMAT}'s rate. */
export type MicPcm = Buffer;

type WavFormat = {
  encoding: "int" | "float";
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  blockAlign: number;
};

const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_IEEE_FLOAT = 3;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;

function isWav(bytes: Buffer): boolean {
  return (
    bytes.length >= 12 &&
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WAVE"
  );
}

/**
 * Decode a PCM or IEEE float WAV file to {@link MicPcm}. Other WAV codecs (for example ADPCM)
 * throw, so the caller can try a converter.
 */
export function decodeWav(bytes: Buffer): MicPcm {
  if (!isWav(bytes)) throw new MicAudioError("not a RIFF/WAVE file");
  let format: WavFormat | null = null;
  let data: Buffer | null = null;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString("ascii", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    // A streamed WAV can declare a data size larger than the file. Use what is there.
    const end = Math.min(start + size, bytes.length);
    if (id === "fmt ") {
      if (end - start < 16) throw new MicAudioError("WAV fmt chunk is too short");
      let tag = bytes.readUInt16LE(start);
      const bitsPerSample = bytes.readUInt16LE(start + 14);
      if (tag === WAVE_FORMAT_EXTENSIBLE && end - start >= 26) {
        tag = bytes.readUInt16LE(start + 24);
      }
      if (tag !== WAVE_FORMAT_PCM && tag !== WAVE_FORMAT_IEEE_FLOAT) {
        throw new MicAudioError(`WAV codec 0x${tag.toString(16)} is not PCM`);
      }
      format = {
        encoding: tag === WAVE_FORMAT_IEEE_FLOAT ? "float" : "int",
        channels: bytes.readUInt16LE(start + 2),
        sampleRate: bytes.readUInt32LE(start + 4),
        blockAlign: bytes.readUInt16LE(start + 12),
        bitsPerSample,
      };
    } else if (id === "data") {
      data = bytes.subarray(start, end);
    }
    // Chunks are padded to an even size.
    offset = start + size + (size % 2);
  }
  if (!format) throw new MicAudioError("WAV file has no fmt chunk");
  if (!data) throw new MicAudioError("WAV file has no data chunk");
  const { encoding, channels, sampleRate, bitsPerSample, blockAlign } = format;
  const valid =
    channels >= 1 &&
    channels <= 8 &&
    sampleRate >= 1_000 &&
    sampleRate <= 384_000 &&
    (encoding === "float"
      ? bitsPerSample === 32 || bitsPerSample === 64
      : [8, 16, 24, 32].includes(bitsPerSample)) &&
    blockAlign === (bitsPerSample / 8) * channels;
  if (!valid) {
    throw new MicAudioError(
      `unsupported WAV format: ${encoding} ${bitsPerSample}-bit, ${channels} channels, ${sampleRate} Hz`,
    );
  }
  const frames = Math.floor(data.length / blockAlign);
  if (frames / sampleRate > MAX_MIC_AUDIO_SECONDS) {
    throw new MicAudioError(`audio is longer than ${MAX_MIC_AUDIO_SECONDS} s`);
  }
  const bytesPerSample = bitsPerSample / 8;
  const read = (position: number): number => {
    if (encoding === "float") {
      return bitsPerSample === 32 ? data.readFloatLE(position) : data.readDoubleLE(position);
    }
    switch (bitsPerSample) {
      case 8:
        return (data[position]! - 128) / 128;
      case 16:
        return data.readInt16LE(position) / 32_768;
      case 24:
        return data.readIntLE(position, 3) / 8_388_608;
      default:
        return data.readInt32LE(position) / 2_147_483_648;
    }
  };
  // Mix all channels down to mono.
  const mono = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame++) {
    let sum = 0;
    for (let channel = 0; channel < channels; channel++) {
      sum += read(frame * blockAlign + channel * bytesPerSample);
    }
    mono[frame] = sum / channels;
  }
  return floatToPcm16(resampleLinear(mono, sampleRate, MIC_FORMAT.samplingRate));
}

/** Linear interpolation. Enough for a test microphone; it does not filter aliasing. */
export function resampleLinear(
  input: Float32Array,
  fromRate: number,
  toRate: number,
): Float32Array {
  if (fromRate === toRate || input.length === 0) return input;
  const length = Math.max(1, Math.round((input.length * toRate) / fromRate));
  const output = new Float32Array(length);
  const step = fromRate / toRate;
  for (let index = 0; index < length; index++) {
    const position = index * step;
    const left = Math.floor(position);
    const right = Math.min(left + 1, input.length - 1);
    const fraction = position - left;
    output[index] = input[left]! * (1 - fraction) + input[right]! * fraction;
  }
  return output;
}

export function floatToPcm16(samples: Float32Array): MicPcm {
  const output = Buffer.allocUnsafe(samples.length * 2);
  for (let index = 0; index < samples.length; index++) {
    // The same scale as the reader, so 16-bit input passes through unchanged.
    const value = Math.round(samples[index]! * 32_768);
    output.writeInt16LE(Math.max(-32_768, Math.min(32_767, value)), index * 2);
  }
  return output;
}

export type DecodeMicAudioDependencies = {
  runExec?: typeof execText;
  runBuffer?: typeof execBuffer;
  resolveFfmpeg?: () => string;
  platform?: NodeJS.Platform;
};

/**
 * Decode an audio file to {@link MicPcm}. WAV is decoded here. Other formats need FFmpeg
 * (`SERVE_EMU_FFMPEG` or `ffmpeg` on PATH) or, on macOS, `afconvert`.
 */
export async function decodeMicAudioFile(
  path: string,
  signal?: AbortSignal,
  dependencies: DecodeMicAudioDependencies = {},
): Promise<MicPcm> {
  const info = await stat(path);
  if (!info.isFile()) throw new MicAudioError(`${path} is not a file`);
  if (info.size > MAX_MIC_AUDIO_FILE_BYTES) {
    throw new MicAudioError(`audio file is larger than ${MAX_MIC_AUDIO_FILE_BYTES} bytes`);
  }
  const bytes = await readFile(path);
  return decodeWavOr(bytes, () => convertWithTool(path, signal, dependencies));
}

/** Like {@link decodeMicAudioFile}, for audio that is already in memory, such as an upload. */
export async function decodeMicAudio(
  bytes: Uint8Array,
  signal?: AbortSignal,
  dependencies: DecodeMicAudioDependencies = {},
): Promise<MicPcm> {
  if (bytes.length === 0) throw new MicAudioError("audio file is empty");
  if (bytes.length > MAX_MIC_AUDIO_FILE_BYTES) {
    throw new MicAudioError(`audio file is larger than ${MAX_MIC_AUDIO_FILE_BYTES} bytes`);
  }
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return decodeWavOr(buffer, async () => {
    // The converters read files, so write the upload to a private temporary file.
    const directory = await mkdtemp(join(tmpdir(), "serve-emu-mic-"));
    const input = join(directory, "upload");
    try {
      await writeFile(input, buffer, { mode: 0o600 });
      return await convertWithTool(input, signal, dependencies);
    } finally {
      await rm(input, { force: true });
      await rmdir(directory).catch(() => {});
    }
  });
}

async function decodeWavOr(bytes: Buffer, convert: () => Promise<MicPcm>): Promise<MicPcm> {
  return assertHasSamples(await decodeWavOrConvert(bytes, convert));
}

async function decodeWavOrConvert(bytes: Buffer, convert: () => Promise<MicPcm>): Promise<MicPcm> {
  if (isWav(bytes)) {
    try {
      return decodeWav(bytes);
    } catch (error) {
      // A WAV with a compressed codec can still be converted.
      if (!(error instanceof MicAudioError) || !/is not PCM/.test(error.message)) throw error;
    }
  }
  return convert();
}

/** A file with no whole sample is the caller's fault, so reject it here and not at play. */
function assertHasSamples(pcm: MicPcm): MicPcm {
  if (pcm.length < MIC_BYTES_PER_FRAME) throw new MicAudioError("audio has no samples");
  return pcm;
}

async function convertWithTool(
  path: string,
  signal: AbortSignal | undefined,
  dependencies: DecodeMicAudioDependencies,
): Promise<MicPcm> {
  const runExec = dependencies.runExec ?? execText;
  const runBuffer = dependencies.runBuffer ?? execBuffer;
  const failures: string[] = [];
  const ffmpeg = (dependencies.resolveFfmpeg ?? resolveFfmpeg)();
  const maxPcmBytes = MAX_MIC_AUDIO_SECONDS * MIC_BYTES_PER_SECOND;
  // Bound the decode by the samples ffmpeg writes, not by `-t`. `-t` counts the container's
  // timeline, so an audio track that starts after a video track was cut short, not rejected.
  // Room for one byte more than the limit (so too long audio is seen) and for stderr.
  const maxBuffer = maxPcmBytes + 2 + MAX_FFMPEG_STDERR_BYTES;
  const converted = await runBuffer(
    ffmpeg,
    [
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      // Read only the local file, and only as audio (see MIC_FFMPEG_DEMUXERS).
      "-protocol_whitelist",
      "file",
      "-format_whitelist",
      MIC_FFMPEG_DEMUXERS.join(","),
      "-i",
      path,
      "-ac",
      "1",
      "-ar",
      String(MIC_FORMAT.samplingRate),
      "-f",
      "s16le",
      "pipe:1",
    ],
    { timeout: CONVERT_TIMEOUT_MS, maxBuffer, signal, lane: "background" },
  );
  const tooLong =
    converted.stdout.length > maxPcmBytes ||
    (converted.error instanceof ExecError && converted.error.code === "output-limit");
  if (tooLong) throw new MicAudioError(`audio is longer than ${MAX_MIC_AUDIO_SECONDS} s`);
  if (converted.status === 0 && !converted.error && converted.stdout.length > 0) {
    // ffmpeg writes whole 16-bit samples; drop a torn last byte if the pipe was cut.
    return converted.stdout.subarray(0, converted.stdout.length - (converted.stdout.length % 2));
  }
  failures.push(
    `ffmpeg: ${converted.error?.message || converted.stderr.trim() || `exit status ${converted.status}`}`,
  );

  if ((dependencies.platform ?? process.platform) === "darwin") {
    const directory = await mkdtemp(join(tmpdir(), "serve-emu-mic-"));
    const output = join(directory, "converted.wav");
    const maxWavBytes = maxPcmBytes + MAX_AFCONVERT_WAV_HEADER_BYTES;
    const convertAbort = new AbortController();
    const convertSignal = signal
      ? AbortSignal.any([signal, convertAbort.signal])
      : convertAbort.signal;
    let oversized = false;
    const poll = setInterval(() => {
      void stat(output)
        .then((info) => {
          if (info.size > maxWavBytes) {
            oversized = true;
            convertAbort.abort(
              new MicAudioError(`audio is longer than ${MAX_MIC_AUDIO_SECONDS} s`),
            );
          }
        })
        .catch(() => {});
    }, AFCONVERT_SIZE_POLL_MS);
    try {
      const result = await runExec(
        "afconvert",
        ["-f", "WAVE", "-d", `LEI16@${MIC_FORMAT.samplingRate}`, "-c", "1", path, output],
        { timeout: CONVERT_TIMEOUT_MS, signal: convertSignal, lane: "background" },
      );
      clearInterval(poll);
      if (oversized) throw new MicAudioError(`audio is longer than ${MAX_MIC_AUDIO_SECONDS} s`);
      if (result.status === 0 && !result.error) {
        const outInfo = await stat(output);
        if (outInfo.size > maxWavBytes) {
          throw new MicAudioError(`audio is longer than ${MAX_MIC_AUDIO_SECONDS} s`);
        }
        return decodeWav(await readFile(output));
      }
      failures.push(
        `afconvert: ${result.error?.message || result.stderr.trim() || `exit status ${result.status}`}`,
      );
    } finally {
      clearInterval(poll);
      await rm(output, { force: true });
      await rmdir(directory).catch(() => {});
    }
  }
  throw new MicAudioError(
    `cannot decode the audio file: use a PCM WAV file, or install ffmpeg (${failures.join("; ")})`,
  );
}

import { existsSync } from "fs";
import { join } from "path";

export const AUDIO_TAP = join(import.meta.dir, "../../dist/simaudio/serve-sim-audio-tap");
export const AUDIO_FIXTURE_APP = join(
  import.meta.dir,
  "../../dist/simaudio/ServeSimAudioFixture.app",
);
export const AUDIO_FIXTURE_BUNDLE_ID = "dev.expo.serve-sim.audio-fixture";
export const SAMPLE_RATE = 48_000;
export const CHUNK_BYTES = 3_840;
export const BYTES_PER_SECOND = SAMPLE_RATE * 2 * 4;

export const audioTapBuilt = (): boolean => existsSync(AUDIO_TAP);

export type AudioTapEvent =
  | { event: "ready" }
  | { event: "processes"; names: string[] }
  | { event: "error"; code: string; message: string }
  /** A stderr line that was not a JSON object. It makes `toEqual` checks fail. */
  | { event: "invalid"; line: string };

export interface AudioTapRun {
  proc: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">>;
  /** Every stdout byte so far. */
  audio(): Buffer;
  /** Every stderr line so far, parsed. */
  events(): AudioTapEvent[];
  /** Resolves when `match` sees an event, or rejects after `timeoutMs`. */
  waitForEvent(match: (event: AudioTapEvent) => boolean, timeoutMs: number): Promise<AudioTapEvent>;
  /** Sends `signal` and resolves with the exit code once stdout and stderr are fully read. */
  stop(signal?: NodeJS.Signals): Promise<number>;
  /** Resolves with the exit code once the helper exits and its output is fully read. */
  finished(): Promise<number>;
}

export function startAudioTap(args: string[]): AudioTapRun {
  const proc = Bun.spawn([AUDIO_TAP, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const chunks: Buffer[] = [];
  const events: AudioTapEvent[] = [];
  const parse = (line: string): AudioTapEvent => {
    try {
      const value = JSON.parse(line) as unknown;
      if (value && typeof value === "object" && "event" in value) return value as AudioTapEvent;
    } catch {}
    return { event: "invalid", line };
  };
  const readStdout = (async () => {
    for await (const chunk of proc.stdout) chunks.push(Buffer.from(chunk));
  })();
  const readStderr = (async () => {
    const decoder = new TextDecoder();
    let pendingLine = "";
    for await (const chunk of proc.stderr) {
      pendingLine += decoder.decode(chunk, { stream: true });
      let newline: number;
      while ((newline = pendingLine.indexOf("\n")) >= 0) {
        events.push(parse(pendingLine.slice(0, newline)));
        pendingLine = pendingLine.slice(newline + 1);
      }
    }
    // Every event ends with a newline; anything left is a broken line.
    if (pendingLine.length > 0) events.push({ event: "invalid", line: pendingLine });
  })();
  const finished = async (): Promise<number> => {
    const code = await proc.exited;
    await Promise.all([readStdout, readStderr]);
    return code;
  };
  return {
    proc,
    audio: () => Buffer.concat(chunks),
    events: () => [...events],
    async waitForEvent(match, timeoutMs) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = events.find(match);
        if (found) return found;
        if (proc.exitCode !== null) break;
        await Bun.sleep(20);
      }
      if (proc.exitCode !== null) await readStderr; // An event written just before exit.
      const found = events.find(match);
      if (found) return found;
      throw new Error(`no matching event; exit ${proc.exitCode}; events ${JSON.stringify(events)}`);
    },
    async stop(signal = "SIGTERM") {
      if (proc.exitCode === null) proc.kill(signal);
      return await finished();
    },
    finished,
  };
}

/** The left channel of interleaved stereo float32 little-endian audio. */
export function leftChannel(audio: Buffer): Float32Array {
  const frames = Math.floor(audio.length / 8);
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) out[i] = audio.readFloatLE(i * 8);
  return out;
}

/** Normalized power of one frequency (Goertzel). A pure sine of amplitude A gives about A²/4. */
export function tonePower(samples: Float32Array, frequency: number): number {
  const coefficient = 2 * Math.cos((2 * Math.PI * frequency) / SAMPLE_RATE);
  let previous = 0;
  let beforePrevious = 0;
  for (const sample of samples) {
    const next = sample + coefficient * previous - beforePrevious;
    beforePrevious = previous;
    previous = next;
  }
  const power =
    previous * previous + beforePrevious * beforePrevious - coefficient * previous * beforePrevious;
  return power / (samples.length * samples.length);
}

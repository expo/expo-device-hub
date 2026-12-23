/**
 * Signal checks for the `mic play` recording of the mic e2e test. This module has no Simulator
 * and no file I/O, so `mic-replay-analysis.test.ts` tests it with synthetic signals.
 */

/** RMS level (dBFS) of `[start, start + count)`. Exact silence is -200. */
export function windowRmsDb(samples: Float32Array, start: number, count: number): number {
  if (count <= 0) return -200;
  let sumSq = 0;
  for (let i = 0; i < count; i++) {
    const sample = samples[start + i]!;
    sumSq += sample * sample;
  }
  const rms = Math.sqrt(sumSq / count);
  return rms > 0 ? 20 * Math.log10(rms) : -200;
}

/** Sine-equivalent RMS level (dBFS) at `hz` over `[start, start + count)`. */
export function goertzelDb(
  samples: Float32Array,
  start: number,
  count: number,
  rate: number,
  hz: number,
): number {
  if (count <= 0) return -200;
  const omega = (2 * Math.PI * hz) / rate;
  const coeff = 2 * Math.cos(omega);
  let q1 = 0;
  let q2 = 0;
  for (let i = 0; i < count; i++) {
    const q0 = coeff * q1 - q2 + samples[start + i]!;
    q2 = q1;
    q1 = q0;
  }
  const power = q1 * q1 + q2 * q2 - q1 * q2 * coeff;
  const rms = Math.sqrt(Math.max(0, 2 * power)) / count;
  return rms > 0 ? 20 * Math.log10(rms) : -200;
}

/** A file of two tones, one after the other, each a sine at the same level. */
export interface TwoToneSpec {
  firstHz: number;
  firstSec: number;
  secondHz: number;
  secondSec: number;
  /** RMS level of each tone, in dBFS. */
  toneDb: number;
}

/** What one analysis window holds. `other` is a mix, a part of a tone, or another sound. */
type WindowKind = "first" | "second" | "silent" | "other";

interface ToneWindow {
  offsetSec: number;
  rmsDb: number;
  dbFirst: number;
  dbSecond: number;
  kind: WindowKind;
}

export type ReplayFailure =
  /** The recording has no sample above the sound threshold. */
  | "no-sound"
  /** A window does not hold a whole number of cycles of each tone at this sample rate. */
  | "window-not-whole-cycles"
  /** The sound starts in the first 50 ms, or the part before it is not digital silence. */
  | "leading-silence"
  /** The sound ends in the last 100 ms, or the part after it is not digital silence. */
  | "trailing-silence"
  /** The sound is shorter than 21 windows. */
  | "too-short"
  /** The first window that holds a tone holds the second tone: playback did not start at frame 0. */
  | "starts-with-second-tone"
  /** No window holds the second tone at its level. */
  | "no-second-tone"
  /** The second tone starts more than 150 ms early: playback started late in the file. */
  | "second-tone-early"
  /** The first tone, without the gaps in it, is more than 100 ms longer than in the file. */
  | "first-tone-long"
  /** The length of the sound is more than 150 ms from the length of the file. */
  | "sound-length"
  /** The RMS level of the first-tone part is more than 1.5 dB from the tone level. */
  | "first-level"
  /** The second-tone part is more than 250 ms short. */
  | "second-too-short"
  /** The RMS level of the second-tone part is more than 1.5 dB from the tone level. */
  | "second-level"
  /** More than `MAX_NON_TONE_SEC` of the sound is not the tone that the file has at that time. */
  | "tone-gaps"
  /** The first tone is there again after the second tone started. */
  | "first-tone-returned";

export interface TwoToneReplayAnalysis {
  /** Empty when the recording is the whole file, played one time from frame 0. */
  failures: ReplayFailure[];
  /** Measured values, for the message of a failed assertion. */
  stats: Record<string, unknown>;
}

const WINDOW_SEC = 0.02;
// -80 dBFS. The recording is 0.0 before and after the sound, except for some samples next to
// each edge of the sound that are below this level: 14 to 18 samples with a peak of 9.4e-5 in
// 3 recordings on iOS 27.2 on one Mac. The silence checks use an RMS limit of -100 dBFS.
const SOUND_THRESHOLD = 1e-4;
const SILENT_WINDOW_DB = -60;
/**
 * How much of the sound can be something other than the expected tone. One reader underrun
 * gives a run of zeros, and the tone after it has a different phase. A mic helper that was
 * stopped for 80 ms gave a 20.7 ms run (2 windows), and 150 ms gave a 95.4 ms run (5 windows):
 * one recording each on iOS 27.2 on one Mac. 0.2 s is room for one run of 150 ms, which
 * changes at most 9 windows.
 */
const MAX_NON_TONE_SEC = 0.2;

/** The total length of the silent runs of at least 1 ms. A tone is never silent for that long. */
function silentSec(samples: Float32Array, sampleRate: number, start: number, end: number): number {
  let total = 0;
  let run = 0;
  for (let i = start; i <= end; i++) {
    if (i < end && Math.abs(samples[i]!) <= SOUND_THRESHOLD) {
      run++;
      continue;
    }
    if (run >= sampleRate / 1000) total += run;
    run = 0;
  }
  return total / sampleRate;
}

/**
 * Checks a recording of `spec` that has silence before and after it: the first tone from frame
 * 0, then the second tone, each one time and at its level.
 *
 * It looks at 20 ms windows, each a whole number of cycles of both tones, so the level of a
 * tone in a window does not change with its phase. A short gap changes only the windows that it
 * touches. A level over a whole segment does not have this property: after a gap, the phase of
 * the tone changes and the sum can cancel, although the tone is at its level.
 */
export function analyzeTwoToneReplay(
  samples: Float32Array,
  sampleRate: number,
  spec: TwoToneSpec,
): TwoToneReplayAnalysis {
  const failures: ReplayFailure[] = [];
  const fail = (failure: ReplayFailure) => {
    if (!failures.includes(failure)) failures.push(failure);
  };

  let firstSound = -1;
  let lastSound = -1;
  for (let i = 0; i < samples.length; i++) {
    if (Math.abs(samples[i]!) > SOUND_THRESHOLD) {
      if (firstSound < 0) firstSound = i;
      lastSound = i;
    }
  }
  if (firstSound < 0) return { failures: ["no-sound"], stats: { samples: samples.length } };

  const winSamples = Math.round(sampleRate * WINDOW_SEC);
  for (const hz of [spec.firstHz, spec.secondHz]) {
    const cycles = (winSamples * hz) / sampleRate;
    if (Math.abs(cycles - Math.round(cycles)) > 1e-9) fail("window-not-whole-cycles");
  }

  if (firstSound <= Math.round(sampleRate * 0.05) || windowRmsDb(samples, 0, firstSound) >= -100) {
    fail("leading-silence");
  }
  const tail = samples.length - lastSound - 1;
  if (
    lastSound >= samples.length - Math.round(sampleRate * 0.1) ||
    windowRmsDb(samples, lastSound + 1, tail) >= -100
  ) {
    fail("trailing-silence");
  }

  // A window holds a tone only when the tone is at its level and the other tone is not there.
  // So a silent window is never a tone.
  const isTone = (db: number, otherDb: number) =>
    db >= spec.toneDb - 2.0 && db <= spec.toneDb + 1.5 && otherDb < db - 12;
  const windows: ToneWindow[] = [];
  for (let start = firstSound; start + winSamples <= lastSound + 1; start += winSamples) {
    const rmsDb = windowRmsDb(samples, start, winSamples);
    const dbFirst = goertzelDb(samples, start, winSamples, sampleRate, spec.firstHz);
    const dbSecond = goertzelDb(samples, start, winSamples, sampleRate, spec.secondHz);
    let kind: WindowKind = "other";
    if (isTone(dbFirst, dbSecond)) kind = "first";
    else if (isTone(dbSecond, dbFirst)) kind = "second";
    else if (rmsDb < SILENT_WINDOW_DB) kind = "silent";
    windows.push({ offsetSec: (start - firstSound) / sampleRate, rmsDb, dbFirst, dbSecond, kind });
  }
  const soundSec = (lastSound - firstSound + 1) / sampleRate;
  const stats: Record<string, unknown> = {
    sampleRate,
    firstSound,
    lastSound,
    soundSec,
    windowCount: windows.length,
    firstWindow: windows[0],
  };
  if (windows.length <= 20) fail("too-short");

  const expectedSec = spec.firstSec + spec.secondSec;
  if (soundSec < expectedSec - 0.15 || soundSec > expectedSec + 0.15) fail("sound-length");

  // The opening is the first tone. A gap can hide the first windows, so this looks at the first
  // window that holds a tone, not at window 0.
  const firstTone = windows.find((w) => w.kind === "first" || w.kind === "second");
  if (firstTone?.kind === "second") fail("starts-with-second-tone");

  const secondIdx = windows.findIndex((w) => w.kind === "second");
  if (secondIdx <= 0) {
    fail("no-second-tone");
    return { failures, stats };
  }

  // The second tone starts `firstSec` after the sound starts. If playback starts late in the
  // file, the second tone comes early by the same time.
  const openingSec = windows[secondIdx]!.offsetSec;
  stats.openingSec = openingSec;
  if (openingSec < spec.firstSec - 0.15) fail("second-tone-early");
  // The end of the first tone is a separate limit: a gap at the change of tone moves the first
  // window of the second tone later, but it does not make the first tone longer.
  let lastFirstIdx = secondIdx - 1;
  while (lastFirstIdx >= 0 && windows[lastFirstIdx]!.kind !== "first") lastFirstIdx--;
  const firstToneEndSec = (lastFirstIdx + 1) * WINDOW_SEC;
  stats.firstToneEndSec = firstToneEndSec;
  // After an underrun the file goes on where it stopped, so a gap in the first tone moves its end
  // later by the length of the gap. `MAX_NON_TONE_SEC` limits the gaps.
  const gapSec = silentSec(
    samples,
    sampleRate,
    firstSound,
    firstSound + (lastFirstIdx + 1) * winSamples,
  );
  if (firstToneEndSec - gapSec > spec.firstSec + 0.1) fail("first-tone-long");

  // The window before `secondIdx` can hold the change of tone, so no part uses it.
  const openingEnd = firstSound + Math.max(1, secondIdx - 1) * winSamples;
  const openingRmsDb = windowRmsDb(samples, firstSound, openingEnd - firstSound);
  stats.openingRmsDb = openingRmsDb;
  if (openingRmsDb < spec.toneDb - 1.5 || openingRmsDb > spec.toneDb + 1.5) fail("first-level");

  const secondStart = firstSound + (secondIdx + 1) * winSamples;
  const secondEnd = lastSound + 1 - winSamples;
  if (secondEnd - secondStart <= Math.round(sampleRate * (spec.secondSec - 0.25))) {
    fail("second-too-short");
  }
  const secondRmsDb = windowRmsDb(samples, secondStart, secondEnd - secondStart);
  stats.secondRmsDb = secondRmsDb;
  if (secondRmsDb < spec.toneDb - 1.5 || secondRmsDb > spec.toneDb + 1.5) fail("second-level");

  // Each part is its tone in almost every window. The RMS limits above do not show which tone
  // a part holds, and a level over the whole part fails on one short gap.
  const nonTone = windows.filter((w, i) =>
    i < secondIdx - 1 ? w.kind !== "first" : i >= secondIdx && w.kind !== "second",
  );
  stats.nonToneWindows = nonTone.length;
  stats.nonToneSample = nonTone.slice(0, 12);
  if (nonTone.length * WINDOW_SEC > MAX_NON_TONE_SEC + 1e-9) fail("tone-gaps");

  // The first tone never returns once the second tone has started. The limit is an absolute
  // level, 12 dB below the tone, so a silent window has no first tone. For this file, the cut
  // edges of the second tone at a gap give at most -30.4 dBFS at the first frequency in one
  // window (the worst case of a computed set of gaps and phase changes).
  const returned = windows.slice(secondIdx).find((w) => w.dbFirst >= spec.toneDb - 12);
  if (returned) {
    stats.returned = returned;
    fail("first-tone-returned");
  }

  return { failures, stats };
}

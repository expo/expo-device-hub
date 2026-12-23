import { describe, expect, test } from "bun:test";

import {
  analyzeTwoToneReplay,
  goertzelDb,
  type TwoToneSpec,
  windowRmsDb,
} from "./mic-replay-analysis";

const RATE = 44_100;
// The file of the mic e2e test: a full-scale-0.5 sine has an RMS of -9.03 dBFS.
const SPEC: TwoToneSpec = {
  firstHz: 1000,
  firstSec: 1.8,
  secondHz: 500,
  secondSec: 3.0,
  toneDb: -9.0,
};

const frames = (seconds: number) => Math.round(seconds * RATE);

function sine(hz: number, seconds: number, amplitude = 0.5): Float32Array {
  const out = new Float32Array(frames(seconds));
  for (let i = 0; i < out.length; i++) out[i] = amplitude * Math.sin((2 * Math.PI * hz * i) / RATE);
  return out;
}
const silence = (seconds: number) => new Float32Array(frames(seconds));
function concat(...parts: Float32Array[]): Float32Array {
  const out = new Float32Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** The sound of the file, with each tone at phase 0 at its start, as the e2e test writes it. */
function fileSound(fromSec = 0): Float32Array {
  return concat(sine(SPEC.firstHz, SPEC.firstSec), sine(SPEC.secondHz, SPEC.secondSec)).subarray(
    frames(fromSec),
  );
}
/** A recording of `sound`: digital silence, the sound, digital silence. */
function recording(sound: Float32Array): Float32Array {
  return concat(silence(0.3), sound, silence(0.5));
}
/**
 * One reader underrun `atSec` into the sound: zeros for `gapSec`, and then the sound goes on
 * `skipSec` later than it would have, so the tone has a different phase after the gap. With
 * `skipSec` at -`gapSec` the sound goes on where it stopped.
 */
function withUnderrun(
  sound: Float32Array,
  atSec: number,
  gapSec: number,
  skipSec = 0,
): Float32Array {
  const start = frames(atSec);
  const gap = frames(gapSec);
  return concat(
    sound.subarray(0, start),
    new Float32Array(gap),
    sound.subarray(start + gap + frames(skipSec)),
  );
}
const analyze = (sound: Float32Array) => analyzeTwoToneReplay(recording(sound), RATE, SPEC);

describe("goertzelDb and windowRmsDb", () => {
  test("give the level of a tone at its frequency, and no level at the other frequency", () => {
    const tone = sine(1000, 0.02);
    expect(windowRmsDb(tone, 0, tone.length)).toBeCloseTo(-9.03, 2);
    expect(goertzelDb(tone, 0, tone.length, RATE, 1000)).toBeCloseTo(-9.03, 2);
    expect(goertzelDb(tone, 0, tone.length, RATE, 500)).toBeLessThan(-100);
  });

  test("give -200 for digital silence and for an empty window", () => {
    const quiet = silence(0.02);
    expect(windowRmsDb(quiet, 0, quiet.length)).toBe(-200);
    expect(goertzelDb(quiet, 0, quiet.length, RATE, 1000)).toBe(-200);
    expect(windowRmsDb(quiet, 0, 0)).toBe(-200);
    expect(goertzelDb(quiet, 0, 0, RATE, 1000)).toBe(-200);
  });
});

describe("analyzeTwoToneReplay", () => {
  test("passes the whole file, played one time from frame 0", () => {
    const analysis = analyze(fileSound());
    expect(analysis.failures, JSON.stringify(analysis.stats)).toEqual([]);
    expect(analysis.stats.openingSec).toBeCloseTo(1.8, 6);
    expect(analysis.stats.nonToneWindows).toBe(0);
  });

  test("passes with one reader underrun of 2 ms to 150 ms at any time in the sound", () => {
    const failed: string[] = [];
    let cases = 0;
    // 0.5 ms is half a cycle of the first tone and 1 ms is half a cycle of the second tone:
    // these make the tone after the gap cancel the tone before it in a sum over a whole part.
    for (const skipSec of [0, 0.0005, 0.001, 0.0073]) {
      for (const gapSec of [0.002, 0.005, 0.01, 0.0207, 0.035, 0.06, 0.0954, 0.12, 0.15]) {
        // From 10 ms into the sound to 10 ms before its end, in steps that are not a whole
        // number of windows. The list has gaps across the change of tone at 1.8 s.
        for (let atSec = 0.01; atSec + gapSec + skipSec <= 4.79; atSec += 0.1937) {
          cases++;
          const { failures } = analyze(withUnderrun(fileSound(), atSec, gapSec, skipSec));
          if (failures.length > 0) {
            failed.push(`gap ${gapSec} s at ${atSec.toFixed(4)} s, skip ${skipSec} s: ${failures}`);
          }
        }
      }
    }
    expect(cases).toBeGreaterThan(800);
    expect(failed).toEqual([]);
  });

  test("passes with one reader underrun of up to 120 ms after which the file goes on where it stopped", () => {
    const failed: string[] = [];
    for (const gapSec of [0.0207, 0.06, 0.0954, 0.12]) {
      for (let atSec = 0.01; atSec <= 4.79; atSec += 0.1937) {
        const { failures } = analyze(withUnderrun(fileSound(), atSec, gapSec, -gapSec));
        if (failures.length > 0)
          failed.push(`gap ${gapSec} s at ${atSec.toFixed(4)} s: ${failures}`);
      }
    }
    expect(failed).toEqual([]);
  });

  test("fails when the first tone itself is more than 100 ms too long", () => {
    const sound = concat(sine(SPEC.firstHz, 1.94), sine(SPEC.secondHz, SPEC.secondSec));
    expect(analyze(sound).failures).toEqual(["first-tone-long"]);
    // Short gaps count only for their own length.
    let holed = concat(sine(SPEC.firstHz, 2.0), sine(SPEC.secondHz, 2.85));
    for (let i = 0; i < 10; i++) holed = withUnderrun(holed, 0.105 + i * 0.16, 0.005, -0.005);
    expect(analyze(holed).failures).toEqual(["first-tone-long"]);
  });

  test("passes with an underrun that hides the start of the sound or the change of tone", () => {
    // The first 10 ms are there, then 150 ms of zeros: window 0 is not a whole tone.
    expect(analyze(withUnderrun(fileSound(), 0.01, 0.15, 0.001)).failures).toEqual([]);
    // Zeros from 1.75 s to 1.90 s: the first whole window of the second tone is 100 ms late.
    const hidden = analyze(withUnderrun(fileSound(), 1.75, 0.15));
    expect(hidden.failures, JSON.stringify(hidden.stats)).toEqual([]);
    expect(hidden.stats.openingSec).toBeCloseTo(1.9, 6);
    expect(hidden.stats.firstToneEndSec).toBeCloseTo(1.74, 6);
  });

  test("fails when one underrun is longer than the room for it", () => {
    expect(analyze(withUnderrun(fileSound(), 2.5, 0.3)).failures).toEqual(["tone-gaps"]);
  });

  test("fails when playback starts 0.5 s into the file", () => {
    const analysis = analyze(fileSound(0.5));
    expect(analysis.stats.openingSec).toBeCloseTo(1.3, 6);
    expect(analysis.failures).toContain("second-tone-early");
    expect(analysis.failures).toContain("sound-length");
  });

  test("accepts a start that is at most 150 ms late, and no more", () => {
    expect(analyze(fileSound(0.1)).failures).toEqual([]);
    expect(analyze(fileSound(0.14)).failures).toEqual([]);
    expect(analyze(fileSound(0.16)).failures).toEqual(["sound-length", "second-tone-early"]);
    expect(analyze(fileSound(0.2)).failures).toEqual(["sound-length", "second-tone-early"]);
  });

  test("fails when the first tone returns after the second tone started", () => {
    for (const returnSec of [0.06, 0.3]) {
      // The same length as the file, so only the return of the tone is wrong.
      const sound = concat(
        sine(SPEC.firstHz, SPEC.firstSec),
        sine(SPEC.secondHz, 1.5),
        sine(SPEC.firstHz, returnSec),
        sine(SPEC.secondHz, 1.5 - returnSec),
      );
      expect(analyze(sound).failures, `return of ${returnSec} s`).toContain("first-tone-returned");
    }
    // A return of 60 ms is in the room for one underrun: only the return check finds it.
    const short = concat(
      sine(SPEC.firstHz, SPEC.firstSec),
      sine(SPEC.secondHz, 1.5),
      sine(SPEC.firstHz, 0.06),
      sine(SPEC.secondHz, 1.44),
    );
    expect(analyze(short).failures).toEqual(["first-tone-returned"]);
  });

  test("fails when the file plays again from frame 0 after its end", () => {
    const failures = analyze(concat(fileSound(), fileSound())).failures;
    expect(failures).toContain("first-tone-returned");
    expect(failures).toContain("sound-length");
  });

  test("does not read a silent window in the second part as a return of the first tone", () => {
    // 60 ms of zeros gives 2 or 3 windows of digital silence, where both levels are -200.
    for (const atSec of [2.0, 2.507, 3.3, 4.6]) {
      const analysis = analyze(withUnderrun(fileSound(), atSec, 0.06));
      expect(analysis.failures, `gap at ${atSec} s`).toEqual([]);
    }
    // A silent run that is too long fails as a gap, and never as a return of the first tone.
    const longGap = analyze(withUnderrun(fileSound(), 2.5, 0.5));
    expect(longGap.failures).toEqual(["tone-gaps"]);
    expect(longGap.stats.returned).toBeUndefined();
  });

  test("does not count silence as a tone", () => {
    // 0.2 s of the first tone, then silence where the rest of the first tone must be.
    const quietOpening = analyze(
      concat(sine(SPEC.firstHz, 0.2), silence(1.6), sine(SPEC.secondHz, 3.0)),
    );
    expect(quietOpening.stats.openingSec).toBeCloseTo(1.8, 6);
    expect(quietOpening.failures).toContain("tone-gaps");
    expect(quietOpening.failures).toContain("first-level");
    // The first tone only: the silence after it is not the second tone.
    expect(analyze(sine(SPEC.firstHz, SPEC.firstSec)).failures).toContain("no-second-tone");
    expect(analyzeTwoToneReplay(silence(2), RATE, SPEC).failures).toEqual(["no-sound"]);
  });

  test("fails when a part has the level of its tone at another frequency", () => {
    // 750 Hz is 15 cycles in a window, so the first part has the right RMS and no first tone.
    const analysis = analyze(concat(sine(750, SPEC.firstSec), sine(SPEC.secondHz, 3.0)));
    expect(analysis.stats.openingRmsDb).toBeCloseTo(-9.03, 2);
    expect(analysis.failures).not.toContain("first-level");
    expect(analysis.failures).toContain("tone-gaps");
    expect(analysis.failures).toContain("starts-with-second-tone");
  });

  test("fails when a tone is not at its level", () => {
    const quiet = concat(sine(SPEC.firstHz, SPEC.firstSec, 0.25), sine(SPEC.secondHz, 3.0));
    expect(analyze(quiet).failures).toContain("first-level");
    const quietSecond = concat(sine(SPEC.firstHz, SPEC.firstSec), sine(SPEC.secondHz, 3.0, 0.25));
    expect(analyze(quietSecond).failures).toContain("no-second-tone");
  });

  test("fails without digital silence before and after the sound", () => {
    const noLead = analyzeTwoToneReplay(
      concat(silence(0.02), fileSound(), silence(0.5)),
      RATE,
      SPEC,
    );
    expect(noLead.failures).toEqual(["leading-silence"]);
    const noTail = analyzeTwoToneReplay(
      concat(silence(0.3), fileSound(), silence(0.05)),
      RATE,
      SPEC,
    );
    expect(noTail.failures).toEqual(["trailing-silence"]);
  });

  test("refuses a sample rate where a window is not whole cycles of each tone", () => {
    const spec = { ...SPEC, firstHz: 1010 };
    expect(analyzeTwoToneReplay(recording(fileSound()), RATE, spec).failures).toContain(
      "window-not-whole-cycles",
    );
  });
});

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { existsSync } from "fs";

import {
  AUDIO_FIXTURE_APP,
  AUDIO_FIXTURE_BUNDLE_ID,
  AUDIO_TAP,
  BYTES_PER_SECOND,
  type AudioTapRun,
  audioTapBuilt,
  leftChannel,
  startAudioTap,
  tonePower,
} from "./audio-tap-helpers";
import { e2eDevice, requireE2E } from "./e2e-preconditions";

// The real tap needs macOS "System Audio Recording" for serve-sim-audio-tap, which
// only a person can allow. CI has no approved launcher yet (LLP 0032, "iOS capture
// permission"), so these tests run only when SERVE_SIM_AUDIO_TAP_E2E=1. Tone mode
// covers the same output path on CI in audio-tap-helper.test.ts.
const OPTED_IN = process.env.SERVE_SIM_AUDIO_TAP_E2E === "1";
if (!OPTED_IN) {
  console.warn(
    `skipping audio-tap.e2e: it needs macOS System Audio Recording for ${AUDIO_TAP}. ` +
      "Allow it, then set SERVE_SIM_AUDIO_TAP_E2E=1 and SERVE_SIM_AUDIO_TAP_SECOND_UDID.",
  );
}

/** The simulator's state ("Booted", "Shutdown", ...), or null when it is not found. */
function deviceState(udid: string): string | null {
  try {
    const out = execFileSync("xcrun", ["simctl", "list", "devices", "-j"], {
      encoding: "utf-8",
      timeout: 30_000,
    });
    const { devices } = JSON.parse(out) as {
      devices: Record<string, { udid: string; state: string }[]>;
    };
    const found = Object.values(devices)
      .flat()
      .find((device) => device.udid === udid);
    return found?.state ?? null;
  } catch {
    return null;
  }
}

function booted(udid: string | undefined): string | null {
  return udid && deviceState(udid) === "Booted" ? udid : null;
}

const first = OPTED_IN ? e2eDevice() : null;
// A second simulator proves that one tap never hears another simulator. Only the
// two tests that need it skip without it; once it is named, it must be usable.
const secondRequested = process.env.SERVE_SIM_AUDIO_TAP_SECOND_UDID?.trim();
const secondUdid = OPTED_IN ? booted(secondRequested) : null;
const second = secondUdid === first ? null : secondUdid;
const artifacts = audioTapBuilt() && existsSync(AUDIO_FIXTURE_APP);
if (OPTED_IN) {
  requireE2E("audio tap capture", first !== null && artifacts);
  if (secondRequested) {
    requireE2E("audio tap isolation (SERVE_SIM_AUDIO_TAP_SECOND_UDID)", second !== null);
  }
}

function launchFixture(udid: string, args: string[]): void {
  execFileSync(
    "xcrun",
    ["simctl", "launch", "--terminate-running-process", udid, AUDIO_FIXTURE_BUNDLE_ID, ...args],
    { stdio: "ignore", timeout: 60_000 },
  );
}

function terminateFixture(udid: string): void {
  try {
    execFileSync("xcrun", ["simctl", "terminate", udid, AUDIO_FIXTURE_BUNDLE_ID], {
      stdio: "ignore",
      timeout: 30_000,
    });
  } catch {
    // Not running.
  }
}

/** The left channel of the last `seconds` of audio. */
function lastSeconds(run: AudioTapRun, seconds: number): Float32Array {
  const audio = run.audio();
  const end = audio.length - (audio.length % 8); // Start on a frame, even mid-read.
  return leftChannel(audio.subarray(Math.max(0, end - seconds * BYTES_PER_SECOND), end));
}

async function startTap(udid: string, processName: string): Promise<AudioTapRun> {
  const run = startAudioTap(["--udid", udid]);
  runs.push(run);
  await run.waitForEvent((event) => event.event === "ready", 10_000);
  await run.waitForEvent(
    (event) => event.event === "processes" && event.names.includes(processName),
    10_000,
  );
  return run;
}

const runs: AudioTapRun[] = [];

describe.skipIf(!OPTED_IN || first === null || !artifacts)(
  "serve-sim-audio-tap real capture",
  () => {
    const devices = [first, second].filter((udid): udid is string => udid !== null);

    beforeAll(() => {
      for (const udid of devices) {
        execFileSync("xcrun", ["simctl", "install", udid, AUDIO_FIXTURE_APP], { timeout: 120_000 });
      }
    }, 300_000);

    afterEach(async () => {
      // Stop every run before an assertion can fail, so none outlives the test.
      const codes = await Promise.all(runs.splice(0).map((run) => run.stop()));
      expect(codes).toEqual(codes.map(() => 0));
    });

    afterAll(() => {
      for (const udid of devices) terminateFixture(udid);
    }, 120_000);

    test("captures the tone an app plays", async () => {
      launchFixture(first!, ["-freq", "523"]);
      const run = await startTap(first!, "ServeSimAudioFixture");
      await Bun.sleep(2_000);
      const left = lastSeconds(run, 2);
      expect(tonePower(left, 523)).toBeGreaterThan(1e-4);
      expect(tonePower(left, 523)).toBeGreaterThan(1_000 * tonePower(left, 880));
    }, 60_000);

    test("streams silence from a silent simulator, then hears an app that starts later", async () => {
      terminateFixture(first!);
      // Let the simulator's audio go idle, so no tapped process is playing.
      await Bun.sleep(3_000);
      const run = startAudioTap(["--udid", first!]);
      runs.push(run);
      // Silence is not a missing permission: ready comes well inside the 5 s limit.
      await run.waitForEvent((event) => event.event === "ready", 4_000);
      await Bun.sleep(1_000);
      expect(tonePower(lastSeconds(run, 1), 523)).toBeLessThan(1e-8);

      // The app starts after the tap, so the helper must add it to the tap.
      launchFixture(first!, ["-freq", "523"]);
      await run.waitForEvent(
        (event) => event.event === "processes" && event.names.includes("ServeSimAudioFixture"),
        10_000,
      );
      await Bun.sleep(2_000);
      expect(tonePower(lastSeconds(run, 1), 523)).toBeGreaterThan(1e-4);
      expect(run.proc.exitCode).toBeNull();
    }, 60_000);

    test.skipIf(second === null)(
      "each simulator's tap hears only its own simulator",
      async () => {
        launchFixture(first!, ["-freq", "523"]);
        launchFixture(second!, ["-freq", "880"]);
        const [a, b] = await Promise.all([
          startTap(first!, "ServeSimAudioFixture"),
          startTap(second!, "ServeSimAudioFixture"),
        ]);
        await Bun.sleep(2_000);
        const fromFirst = lastSeconds(a, 2);
        const fromSecond = lastSeconds(b, 2);
        expect(tonePower(fromFirst, 523)).toBeGreaterThan(1e-4);
        expect(tonePower(fromFirst, 523)).toBeGreaterThan(1_000 * tonePower(fromFirst, 880));
        expect(tonePower(fromSecond, 880)).toBeGreaterThan(1e-4);
        expect(tonePower(fromSecond, 880)).toBeGreaterThan(1_000 * tonePower(fromSecond, 523));
      },
      90_000,
    );

    // Shuts down the second simulator, which this suite owns, and boots it again.
    test.skipIf(second === null)(
      "exits 4 when its simulator shuts down",
      async () => {
        // Not in `runs`: this run must end with 4, and `finally` stops it whatever happens.
        const run = startAudioTap(["--udid", second!]);
        try {
          await run.waitForEvent((event) => event.event === "ready", 4_000);
          execFileSync("xcrun", ["simctl", "shutdown", second!], { timeout: 60_000 });
          expect(await run.finished()).toBe(4);
          expect(run.events()).toContainEqual(
            expect.objectContaining({ event: "error", code: "device-not-found" }),
          );
        } finally {
          await run.stop("SIGKILL");
          // Boots it only if it is not booted, so a failure above stays the reported one.
          execFileSync("xcrun", ["simctl", "bootstatus", second!, "-b"], {
            stdio: "ignore",
            timeout: 300_000,
          });
        }
      },
      420_000,
    );

    test("captures a system sound from systemsoundserver-simd", async () => {
      // The app plays nothing itself; the 1,500 Hz sound plays in the simulator's sound server.
      launchFixture(first!, ["-systemSoundFreq", "1500"]);
      const run = await startTap(first!, "systemsoundserver-simd");
      await Bun.sleep(4_000);
      const left = lastSeconds(run, 4);
      expect(tonePower(left, 1_500)).toBeGreaterThan(1e-5);
      expect(tonePower(left, 1_500)).toBeGreaterThan(100 * tonePower(left, 523));
    }, 60_000);
  },
);

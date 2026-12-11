import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { clearRegisteredCapabilities, registerCapability } from "../capabilities";
import {
  applyDefaultCapabilities,
  armCapabilityLoader,
  clearLaunchState,
  isCapabilityEnabled,
  releaseCapabilityOwnership,
  removeCapabilityLoaderSync,
} from "../capabilities/runtime/manager";
import { readMicStatus } from "../mic-helper";
import { micCapability } from "../mic-runtime";
import { e2eDevice, readInsert, requireE2E } from "./e2e-preconditions";
import { useTempStateDir } from "./helpers";

const PKG_DIR = join(import.meta.dir, "../..");
const CLI = join(PKG_DIR, "dist/serve-sim.js");
const FIXTURE = join(PKG_DIR, "dist/mic-fixture/ServeSimMicFixture.app");
const APP = "dev.expo.serve-sim.mic-fixture";
const SECOND_APP = "dev.expo.serve-sim.mic-fixture-second";
// Bits of SIMMIC_HEALTH_* in Sources/SimMicInjector/include/ServeSimMicRing.h.
const INITIALIZED_AND_HOOKS_BOUND = 0x03;
const IOPROC_WRAPPED = 0x08;
const INPUT_STARTED = 0x10;
const MISSING_SYMBOL = 0x20;
// A full-scale-0.5 sine has an RMS of 0.5 / sqrt(2), or -9.03 dBFS.
const TONE_DB = -9.0;
const RECORDER = ["-mode", "recorder", "-format", "aac", "-rate", "44100"];
const udid = e2eDevice();
const ready = udid !== null && existsSync(CLI) && existsSync(FIXTURE);
let scratch = "";
// The loader env, helper socket, and shm name are per simulator: pin a free device.
let stateDir: ReturnType<typeof useTempStateDir> | undefined;
requireE2E("mic lifecycle", ready);

function simctl(args: string[]): string {
  return execFileSync("xcrun", ["simctl", ...args], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
  });
}
function cli(args: string[]): string {
  // Bun's execFileSync ignores later process.env changes.
  return execFileSync("node", [CLI, "mic", ...args, "-d", udid!, "--quiet"], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
    env: process.env,
  });
}

/** A 2 s, 44.1 kHz mono 16-bit PCM sine at amplitude 0.5. */
function tone(hz: number): string {
  const rate = 44_100;
  const frames = rate * 2;
  const wav = Buffer.alloc(44 + frames * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + frames * 2, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) {
    wav.writeInt16LE(Math.round(0.5 * 32767 * Math.sin((2 * Math.PI * hz * i) / rate)), 44 + i * 2);
  }
  const path = join(scratch, `tone-${hz}.wav`);
  writeFileSync(path, wav);
  return path;
}
// Whole cycles in 2 s, so a looped file has no seam. Populated in beforeAll when ready.
let wav1000 = "";
let wav660 = "";

/** Two-segment 44.1 kHz mono WAV for verifying frame-0 trigger and pause/resume position. */
function twoTone(firstHz: number, firstSec: number, secondHz: number, secondSec: number): string {
  const rate = 44_100;
  const firstFrames = Math.round(rate * firstSec);
  const secondFrames = Math.round(rate * secondSec);
  const frames = firstFrames + secondFrames;
  const wav = Buffer.alloc(44 + frames * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + frames * 2, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) {
    const hz = i < firstFrames ? firstHz : secondHz;
    const sampleIdx = i < firstFrames ? i : i - firstFrames;
    wav.writeInt16LE(
      Math.round(0.5 * 32767 * Math.sin((2 * Math.PI * hz * sampleIdx) / rate)),
      44 + i * 2,
    );
  }
  const path = join(scratch, `two-tone-${firstHz}-${secondHz}.wav`);
  writeFileSync(path, wav);
  return path;
}
let wavTwoTone = "";

// get_app_container blocks for ~0.5s, so look each container up once.
const containers = new Map<string, string>();
function resultsPath(app: string): string {
  let container = containers.get(app);
  if (!container) {
    container = simctl(["get_app_container", udid!, app, "data"]).trim();
    containers.set(app, container);
  }
  return join(container, "Documents/results.tsv");
}
type Line = { kind: string; fields: string[]; values: Record<string, string> };
function lines(app: string): Line[] {
  const path = resultsPath(app);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf-8")
    .split("\n")
    .filter((line) => line.startsWith("MICFIX\t"))
    .map((line) => {
      const fields = line.split("\t").slice(1);
      const values: Record<string, string> = {};
      for (const field of fields) {
        const eq = field.indexOf("=");
        if (eq > 0) values[field.slice(0, eq)] = field.slice(eq + 1);
      }
      return { kind: fields[0]!, fields, values };
    });
}
const results = (app: string) => lines(app).filter((line) => line.kind === "result");
async function waitFor(
  check: () => boolean | Promise<boolean>,
  ms = 30_000,
  detail?: () => string,
): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check()) && Date.now() < deadline) await Bun.sleep(100);
  expect(await check(), detail?.()).toBe(true);
}

function terminate(app: string): void {
  try {
    simctl(["terminate", udid!, app]);
  } catch {}
}

/** Stops any prior instance and clears results.tsv so the next launch starts clean. */
function prepareLaunch(app: string): void {
  terminate(app);
  // Terminate first so a previous run cannot append a stale line after deletion.
  rmSync(resultsPath(app), { force: true });
}

/** Launches the fixture with a fresh results.tsv and returns its pid. */
function launch(app: string, args: string[], skipPrepare = false): string {
  if (!skipPrepare) prepareLaunch(app);
  const pid = simctl(["launch", udid!, app, ...args, "-clear-results", "1", "-exit", "1"])
    .trim()
    .split(": ")
    .at(-1)!;
  expect(pid).toMatch(/^\d+$/);
  return pid;
}
async function waitForDone(app: string, pid: string, ms = 30_000): Promise<void> {
  await waitFor(
    () => lines(app).some((line) => line.kind === "done" && line.values.pid === pid),
    ms,
    () => `expected done for pid ${pid} in ${JSON.stringify(lines(app))}`,
  );
}
async function record(app: string, args: string[]): Promise<Line> {
  const pid = launch(app, args);
  await waitForDone(app, pid);
  const [result] = results(app);
  expect(result?.values.status, JSON.stringify(lines(app))).toBe("ok");
  return result!;
}

function expectTone(result: Line, hz: number): void {
  expect(result.values.status).toBe("ok");
  const peak = Number(result.values.peakHz);
  expect(peak).toBeGreaterThanOrEqual(hz * 0.99);
  expect(peak).toBeLessThanOrEqual(hz * 1.01);
  const db = Number(result.values.rmsDb);
  expect(db).toBeGreaterThanOrEqual(TONE_DB - 1);
  expect(db).toBeLessThanOrEqual(TONE_DB + 1);
}
function expectSilence(result: Line): void {
  expect(result.values.status).toBe("ok");
  // Exact digital silence is -200 dB. The host microphone would never be this quiet.
  expect(Number(result.values.rmsDb)).toBeLessThan(-100);
  expect(Number(result.values.peakHz)).toBe(0);
}
function expectHealthyHooks(app: string): void {
  const health = lines(app).find(
    (line) => line.kind === "health" && line.values.when === "after-recording",
  );
  expect(health?.values.present, JSON.stringify(lines(app))).toBe("1");
  const flags = Number.parseInt(health!.values.flags!, 16);
  expect(flags & INITIALIZED_AND_HOOKS_BOUND).toBe(INITIALIZED_AND_HOOKS_BOUND);
  expect(flags & IOPROC_WRAPPED).toBe(IOPROC_WRAPPED);
  expect(flags & INPUT_STARTED).toBe(INPUT_STARTED);
  expect(flags & MISSING_SYMBOL).toBe(0);
}
function springboardPid(): string {
  const entry = simctl(["spawn", udid!, "launchctl", "list"])
    .split("\n")
    .find((line) => line.endsWith("\tcom.apple.SpringBoard"));
  const pid = entry?.split("\t")[0] ?? "";
  expect(pid).toMatch(/^\d+$/);
  return pid;
}

let springboard = "";

beforeAll(async () => {
  if (!ready) return;
  scratch = mkdtempSync(join(tmpdir(), "serve-sim-mic-lifecycle-"));
  stateDir = useTempStateDir();
  wav1000 = tone(1000);
  wav660 = tone(660);
  wavTwoTone = twoTone(1000, 1.8, 500, 3.0);
  cli(["disable"]);
  removeCapabilityLoaderSync(udid!);
  clearLaunchState(udid!);
  const second = join(scratch, "Second.app");
  cpSync(FIXTURE, second, { recursive: true });
  execFileSync("plutil", [
    "-replace",
    "CFBundleIdentifier",
    "-string",
    SECOND_APP,
    join(second, "Info.plist"),
  ]);
  execFileSync("codesign", ["--force", "--sign", "-", second], { stdio: "ignore" });
  for (const [app, bundle] of [
    [APP, FIXTURE],
    [SECOND_APP, second],
  ]) {
    try {
      simctl(["uninstall", udid!, app!]);
    } catch {}
    simctl(["install", udid!, bundle!]);
    // Without a grant, iOS shows a microphone prompt that outlives the app and the suite.
    simctl(["privacy", udid!, "grant", "microphone", app!]);
    // Pre-warm container paths so concurrent launches do not stall on get_app_container.
    resultsPath(app!);
  }
  await armCapabilityLoader(udid!);
  springboard = springboardPid();
}, 120_000);

afterAll(() => {
  try {
    if (ready) {
      try {
        cli(["disable"]);
      } finally {
        removeCapabilityLoaderSync(udid!);
        clearLaunchState(udid!);
        for (const app of [APP, SECOND_APP]) {
          terminate(app);
          try {
            simctl(["uninstall", udid!, app]);
          } catch {}
        }
      }
      expect(readInsert(udid!)).toBe("");
    }
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    stateDir?.restore();
  }
}, 120_000);

describe.skipIf(!ready)("device-wide mic lifecycle", () => {
  test("a session arms the mic by default, and an app records exact silence through bound hooks", async () => {
    registerCapability(micCapability);
    try {
      // The path every session takes at start.
      expect(await applyDefaultCapabilities(udid!, null)).toContain("mic");
      expect(isCapabilityEnabled(udid!, "mic")).toBe(true);
      const insert = readInsert(udid!);
      expect(insert).toContain("libServeSimCapabilityLoader.dylib");
      expect(insert).toContain("libSimMicInjector.dylib");
      await Bun.sleep(1000);
      expect(springboardPid()).toBe(springboard);

      expectSilence(await record(APP, [...RECORDER, "-seconds", "2.0"]));
      expectHealthyHooks(APP);
      const status = await readMicStatus(udid!);
      expect(status.alive).toBe(true);
      expect(status.source).toBe("silence");
      expect(status.hookHealth?.hooksBound).toBe(true);
      expect(status.hookHealth?.missingSymbol).toBe(false);
      expect(status.hookHealthError).toBeUndefined();
    } finally {
      try {
        await releaseCapabilityOwnership(udid!, "mic", process.pid);
      } finally {
        clearRegisteredCapabilities();
        try {
          cli(["disable"]);
        } finally {
          terminate(APP);
        }
      }
    }
  }, 90_000);

  test("AVAudioRecorder (AAC) and AVAudioEngine record a file tone at its frequency and level", async () => {
    try {
      cli(["enable", "--file", wav1000, "--loop"]);
      expectTone(await record(APP, [...RECORDER, "-seconds", "2.5"]), 1000);
      expectHealthyHooks(APP);
      // AVAudioEngine can start late with or without the injector, so its length is not checked.
      expectTone(await record(APP, ["-mode", "engine", "-seconds", "2.5"]), 1000);
      expectHealthyHooks(APP);
    } finally {
      try {
        cli(["disable"]);
      } finally {
        terminate(APP);
      }
    }
  }, 90_000);

  test("one running app follows switch, disable, and enable without a restart", async () => {
    registerCapability(micCapability);
    try {
      expect(await applyDefaultCapabilities(udid!, null)).toContain("mic");
      cli(["enable", "--file", wav1000, "--loop"]);
      // Each change lands during an 8 s buffer run that is not checked, leaving headroom on CI
      // for cold `node dist/serve-sim.js` + `simctl` + `waitFor(appCount >= 1)` and ring remap.
      // Checked runs: 1 at 1000 Hz, 3 at 660 Hz, 5 silent, 7 at 1000 Hz again.
      const pid = launch(APP, [...RECORDER, "-seconds", "8.0", "-repeat", "7"]);
      const started = (run: number) =>
        lines(APP).some((line) => line.kind === "start" && line.values.run === String(run));
      const change = async (after: number, args: string[], afterChange?: () => Promise<void>) => {
        await waitFor(
          () => results(APP).length >= after,
          30_000,
          () => `expected ${after} results in ${JSON.stringify(lines(APP))}`,
        );
        cli(args);
        if (afterChange) await afterChange();
        // The change must finish before the run after the next one starts, or that run would
        // still hear the old source.
        expect(started(after + 2), JSON.stringify(lines(APP))).toBe(false);
      };
      await change(1, ["switch", "file", wav660, "--loop"]);
      await change(3, ["disable"]);
      // The session still owns the mic, so disable stops only the feed.
      expect(isCapabilityEnabled(udid!, "mic")).toBe(true);
      expect((await readMicStatus(udid!)).alive).toBe(false);
      // Wait for the already-running app to discover the replacement helper's new shm ring.
      await change(5, ["enable", "--file", wav1000, "--loop"], async () => {
        await waitFor(
          async () => ((await readMicStatus(udid!)).hookHealth?.appCount ?? 0) >= 1,
          5_000,
          () => "expected running app to re-attach to the new mic helper ring",
        );
      });
      await waitForDone(APP, pid, 90_000);

      const runs = results(APP);
      expect(runs).toHaveLength(7);
      for (const run of runs) expect(run.values.status).toBe("ok");
      expectTone(runs[0]!, 1000);
      expectTone(runs[2]!, 660);
      expectSilence(runs[4]!);
      expectTone(runs[6]!, 1000);
      // Every run came from the one process.
      const pids = lines(APP)
        .filter((line) => line.kind === "start")
        .map((line) => line.values.pid);
      expect(new Set(pids)).toEqual(new Set([pid]));
      expectHealthyHooks(APP);
    } finally {
      try {
        await releaseCapabilityOwnership(udid!, "mic", process.pid);
      } finally {
        clearRegisteredCapabilities();
        try {
          cli(["disable"]);
        } finally {
          terminate(APP);
        }
      }
    }
  }, 150_000);

  test("two apps that record at once both get the whole feed", async () => {
    try {
      cli(["enable", "--file", wav660, "--loop"]);
      prepareLaunch(APP);
      prepareLaunch(SECOND_APP);
      const args = [...RECORDER, "-seconds", "3.5"];
      const pids = [launch(APP, args, true), launch(SECOND_APP, args, true)];
      await waitForDone(APP, pids[0]!);
      await waitForDone(SECOND_APP, pids[1]!);
      for (const app of [APP, SECOND_APP]) {
        const runs = results(app);
        expect(runs).toHaveLength(1);
        expectTone(runs[0]!, 660);
        expectHealthyHooks(app);
      }
      const status = await readMicStatus(udid!);
      expect(status.hookHealth?.appCount).toBeGreaterThanOrEqual(2);
      expect(status.hookHealthError).toBeUndefined();
      expect(springboardPid()).toBe(springboard);
    } finally {
      try {
        cli(["disable"]);
      } finally {
        terminate(APP);
        terminate(SECOND_APP);
      }
    }
  }, 90_000);

  test("file source arms at frame 0 until recording starts, pauses on stop, resumes in place, and replays via mic play", async () => {
    try {
      cli(["enable", "--file", wavTwoTone]);
      // Wait longer than the entire 1.8 s 1000 Hz first half with no app recording.
      // Playback must stay armed at frame 0 instead of advancing into the 500 Hz second half.
      await Bun.sleep(2_000);
      const armed = await readMicStatus(udid!);
      expect(armed.alive).toBe(true);
      expect(armed.source).toBe("file");
      expect(armed.playbackState).toBe("armed");
      expect(armed.connected).toBe(false);
      expect(armed.writeFrame).toBe(0);

      // First recording triggers playback from frame 0 -> must hear the 1000 Hz first half.
      expectTone(await record(APP, [...RECORDER, "-seconds", "1.1"]), 1000);
      expectHealthyHooks(APP);

      // Once the app stops recording, playback pauses and holds position instead of running to EOF.
      await waitFor(
        async () => (await readMicStatus(udid!)).playbackState === "armed",
        5_000,
        () => "expected file playback to pause back to armed after recording stopped",
      );
      const paused = await readMicStatus(udid!);
      expect(paused.connected).toBe(false);
      const pausedFrame = paused.writeFrame ?? 0;
      expect(pausedFrame).toBeGreaterThan(0);
      await Bun.sleep(1_200);
      expect((await readMicStatus(udid!)).writeFrame).toBe(pausedFrame);

      // Second recording resumes from the paused position -> full-level 500 Hz second half.
      expectTone(await record(APP, [...RECORDER, "-seconds", "2.0"]), 500);

      // Finish the remaining clip so the non-looping file reaches EOF cleanly.
      await record(APP, [...RECORDER, "-seconds", "2.0"]);
      await waitFor(
        async () => (await readMicStatus(udid!)).playbackState === "ended",
        5_000,
        () => "expected non-looping file to reach ended state after finishing",
      );

      // `serve-sim mic play` immediately replays the ended file from frame 0.
      const beforePlay = (await readMicStatus(udid!)).writeFrame ?? 0;
      const playOut = JSON.parse(cli(["play"])) as {
        ok?: boolean;
        playbackState?: string;
        connected?: boolean;
      };
      expect(playOut.ok).toBe(true);
      expect(playOut.playbackState).toBe("playing");
      expect(playOut.connected).toBe(true);
      await waitFor(
        async () => ((await readMicStatus(udid!)).writeFrame ?? 0) > beforePlay,
        3_000,
        () => "expected mic play to advance writeFrame",
      );
    } finally {
      try {
        cli(["disable"]);
      } finally {
        terminate(APP);
      }
    }
  }, 90_000);

  test("a rejected host-microphone source keeps the current feed, and silence stays exact", async () => {
    try {
      cli(["enable", "--file", wav1000, "--loop"]);
      for (const args of [
        ["switch", "host"],
        ["switch", "microphone"],
        ["enable", "--host"],
      ]) {
        expect(() => cli(args)).toThrow();
      }
      const status = await readMicStatus(udid!);
      expect(status.source).toBe("file");
      expectTone(await record(APP, [...RECORDER, "-seconds", "2.0"]), 1000);
      cli(["switch", "silence"]);
      expect((await readMicStatus(udid!)).source).toBe("silence");
      expectSilence(await record(APP, [...RECORDER, "-seconds", "2.0"]));
    } finally {
      try {
        cli(["disable"]);
      } finally {
        terminate(APP);
      }
    }
  }, 90_000);
});

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFile, execFileSync } from "child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { promisify } from "util";

import { clearRegisteredCapabilities, registerCapability } from "../capabilities";
import {
  applyDefaultCapabilities,
  armCapabilityLoader,
  clearLaunchState,
  isCapabilityEnabled,
  releaseCapabilityOwnership,
  removeCapabilityLoaderSync,
} from "../capabilities/runtime/manager";
import { micCapability } from "../capabilities/mic";
import { readMicStatus } from "../capabilities/mic/helper";
import {
  createFixtureLogReader,
  runServeSimCli,
  SERVE_SIM_CLI,
  simctl,
  springboardPid,
} from "./e2e-helpers";
import { e2eDevice, readInsert, requireE2E } from "./e2e-preconditions";
import { useTempStateDir, waitFor } from "./helpers";
import { analyzeTwoToneReplay, type TwoToneSpec } from "./mic-replay-analysis";

const PKG_DIR = join(import.meta.dir, "../..");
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
const SECOND_NS = 1_000_000_000n;
// Each app records 6.0 s, so the two recordings still share audio when one app starts later
// than the other. One run on iOS 27.2 (Xcode 27.2, one Mac): the recordings started 0.27 s
// apart and had 4.77 s of audio from the same time. So about 4 s of start difference is left
// above the limit of 1 s. Not measured on the CI runtimes. Recordings one after the other give
// a value below 0.
const OVERLAP_CLIP_SECONDS = "6.0";
// One continuous RemoteIO capture across `mic play`: silence, the 4.8 s two-tone file, silence.
// It has no priming silence between runs. 3 runs on iOS 27.2 (Xcode 27.2, one Mac): `mic play`
// returned in 0.08 s to 0.09 s, the silence before the sound was 0.33 s to 0.38 s, and the
// silence after it was 2.83 s to 2.86 s. The check needs 0.1 s of silence after the sound, so
// `mic play` can be about 2.7 s slower. Not measured on the CI runtimes.
const REPLAY_RUN_SECONDS = "8.0";
const REPLAY_SPEC: TwoToneSpec = {
  firstHz: 1000,
  firstSec: 1.8,
  secondHz: 500,
  secondSec: 3.0,
  toneDb: TONE_DB,
};
// A test body blocks in each `cli()` and `simctl()` call, and Bun cannot stop a blocked test.
// So each of these calls has this limit, and the timeout of each test is a sum that the
// comment above the test gives: the awaited waits, 20 s for each blocking call in the body and
// the `finally`, the limits of `springboardPid` (60 s, one `simctl()` call with its default
// limit) and `readInsert` (30 s) where the test calls them, and 10 s. The slowest calls in 3
// runs on iOS 27.2 (one Mac) were `mic enable` at 1.5 s and `simctl launch` at 0.2 s.
const BLOCKING_CALL_TIMEOUT_MS = 20_000;
// `mic enable` and `mic disable` arm or remove the capability loader: their `simctl spawn
// launchctl` steps have limits of 15 s to 30 s each, up to about 150 s in all (`publishLaunchState`
// and `removeCapabilityLoader` in src/capabilities/runtime/manager.ts). A 20 s limit could stop
// the CLI inside its own budget, so these two subcommands get 180 s. Each test timeout below
// is the sum in its comment plus 160 s for each `mic enable` and `mic disable` call.
const MIC_LOADER_CALL_TIMEOUT_MS = 180_000;
const udid = e2eDevice();
const ready = udid !== null && existsSync(SERVE_SIM_CLI) && existsSync(FIXTURE);
let scratch = "";
// The loader env, helper socket, and shm name are per simulator: pin a free device.
let stateDir: ReturnType<typeof useTempStateDir> | undefined;
requireE2E("mic lifecycle", ready);

function cli(args: string[]): string {
  return runServeSimCli(["mic", ...args, "-d", udid!, "--quiet"], {
    timeoutMs:
      args[0] === "enable" || args[0] === "disable"
        ? MIC_LOADER_CALL_TIMEOUT_MS
        : BLOCKING_CALL_TIMEOUT_MS,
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

// The reader looks each data container up once: get_app_container blocks for ~0.5 s.
const fixtureLog = udid
  ? createFixtureLogReader(udid, { defaultApp: APP, relativePath: "Documents/results.tsv" })
  : null;
function resultsPath(app: string): string {
  const path = fixtureLog!.logPath(app);
  expect(path, `${app} has no data container`).not.toBeNull();
  return path!;
}
type Line = { kind: string; fields: string[]; values: Record<string, string> };
function lines(app: string): Line[] {
  return fixtureLog!.lines(app, "MICFIX").map((line) => {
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

function terminate(app: string): void {
  try {
    simctl(["terminate", udid!, app], { timeoutMs: BLOCKING_CALL_TIMEOUT_MS });
  } catch {}
}

/**
 * Stops any prior instance and clears results.tsv so the next launch starts clean. One blocking
 * call: `beforeAll` looked up the container that `resultsPath` reads.
 */
function prepareLaunch(app: string): void {
  terminate(app);
  // Terminate first so a previous run cannot append a stale line after deletion.
  rmSync(resultsPath(app), { force: true });
}

function launchArgs(app: string, args: string[]): string[] {
  return ["launch", udid!, app, ...args, "-clear-results", "1", "-exit", "1"];
}
function launchedPid(stdout: string): string {
  const pid = stdout.trim().split(": ").at(-1)!;
  expect(pid).toMatch(/^\d+$/);
  return pid;
}
/** Launches the fixture with a fresh results.tsv and returns its pid. Two blocking calls. */
function launch(app: string, args: string[]): string {
  prepareLaunch(app);
  return launchedPid(simctl(launchArgs(app, args), { timeoutMs: BLOCKING_CALL_TIMEOUT_MS }));
}
const execFileAsync = promisify(execFile);
/**
 * Launches the fixture without blocking, so that two apps can start at the same time. The
 * caller runs `prepareLaunch` first.
 */
async function launchWithoutBlocking(app: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("xcrun", ["simctl", ...launchArgs(app, args)], {
    encoding: "utf-8",
    timeout: 60_000,
    env: { ...process.env },
  });
  return launchedPid(stdout);
}
async function waitForDone(app: string, pid: string, timeoutMs = 30_000): Promise<void> {
  await waitFor(() => lines(app).some((line) => line.kind === "done" && line.values.pid === pid), {
    timeoutMs,
    message: () => `expected done for pid ${pid} in ${JSON.stringify(lines(app))}`,
  });
}
async function record(app: string, args: string[], waitTimeoutMs = 30_000): Promise<Line> {
  const pid = launch(app, args);
  await waitForDone(app, pid, waitTimeoutMs);
  const [result] = results(app);
  expect(result?.values.status, JSON.stringify(lines(app))).toBe("ok");
  return result!;
}

/** Reads a mono 32-bit float LPCM Core Audio Format (.caf) file written by ServeSimMicFixture. */
function readMonoFloatCaf(path: string): { sampleRate: number; samples: Float32Array } {
  const buf = readFileSync(path);
  expect(buf.length, path).toBeGreaterThan(8);
  expect(buf.toString("ascii", 0, 4), path).toBe("caff");

  let sampleRate = 0;
  let formatFlags = 0;
  let littleEndian = false;
  let hasDesc = false;
  let dataStart = -1;
  let dataEnd = -1;

  let offset = 8;
  while (offset + 12 <= buf.length) {
    const type = buf.toString("ascii", offset, offset + 4);
    const size = buf.readBigInt64BE(offset + 4);
    const body = offset + 12;
    const end = size < 0n ? buf.length : body + Number(size);
    if (type === "desc") {
      expect(end, path).toBeGreaterThanOrEqual(body + 32);
      sampleRate = buf.readDoubleBE(body);
      const formatId = buf.toString("ascii", body + 8, body + 12);
      formatFlags = buf.readUInt32BE(body + 12);
      const bytesPerPacket = buf.readUInt32BE(body + 16);
      const framesPerPacket = buf.readUInt32BE(body + 20);
      const channelsPerFrame = buf.readUInt32BE(body + 24);
      const bitsPerChannel = buf.readUInt32BE(body + 28);
      expect(formatId, path).toBe("lpcm");
      expect(formatFlags & 1, path).toBe(1); // kCAFLinearPCMFormatFlagIsFloat
      expect(channelsPerFrame, path).toBe(1);
      expect(bitsPerChannel, path).toBe(32);
      expect(bytesPerPacket, path).toBe(4);
      expect(framesPerPacket, path).toBe(1);
      littleEndian = (formatFlags & 2) !== 0; // kCAFLinearPCMFormatFlagIsLittleEndian
      hasDesc = true;
    } else if (type === "data") {
      dataStart = body + 4; // skip mEditCount
      dataEnd = Math.min(end, buf.length);
    }
    if (size < 0n) break;
    offset = end;
  }

  expect(hasDesc, `missing desc chunk in ${path}`).toBe(true);
  expect(dataStart, `missing data chunk in ${path}`).toBeGreaterThan(0);
  expect(dataEnd, `empty data chunk in ${path}`).toBeGreaterThan(dataStart);
  const count = Math.floor((dataEnd - dataStart) / 4);
  const samples = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const pos = dataStart + i * 4;
    samples[i] = littleEndian ? buf.readFloatLE(pos) : buf.readFloatBE(pos);
  }
  return { sampleRate, samples };
}

/**
 * Verifies a continuous RemoteIO recording across `mic play`: silence, the first tone from
 * frame 0, the second tone with no return of the first tone, and silence.
 */
function expectTwoToneReplayCaf(cafPath: string, minFrames: number, ioFrames: number): void {
  // The fixture writes the file at the `-rate` of the launch, so `sampleRate` is the argument
  // of this test and not a property of the device. The analysis needs it for its windows.
  const { sampleRate, samples } = readMonoFloatCaf(cafPath);
  expect(samples.length).toBe(ioFrames);
  expect(samples.length).toBeGreaterThanOrEqual(minFrames);
  const analysis = analyzeTwoToneReplay(samples, sampleRate, REPLAY_SPEC);
  expect(analysis.failures, JSON.stringify(analysis.stats)).toEqual([]);
}

/** One number for each channel of a recording, from a comma-separated field of the fixture. */
function channelValues(result: Line, field: "channelRmsDb" | "channelPeakHz"): number[] {
  const values = (result.values[field] ?? "").split(",").filter(Boolean).map(Number);
  expect(values.length, JSON.stringify(result.fields)).toBeGreaterThanOrEqual(1);
  expect(values, JSON.stringify(result.fields)).toHaveLength(Number(result.values.channels));
  return values;
}
function isTone(peakHz: number, rmsDb: number, hz: number): boolean {
  return peakHz >= hz * 0.99 && peakHz <= hz * 1.01 && rmsDb >= TONE_DB - 1 && rmsDb <= TONE_DB + 1;
}
function expectTone(result: Line, hz: number): void {
  expect(result.values.status).toBe("ok");
  const peak = Number(result.values.peakHz);
  expect(peak).toBeGreaterThanOrEqual(hz * 0.99);
  expect(peak).toBeLessThanOrEqual(hz * 1.01);
  const db = Number(result.values.rmsDb);
  expect(db).toBeGreaterThanOrEqual(TONE_DB - 1);
  expect(db).toBeLessThanOrEqual(TONE_DB + 1);
  // Each channel has the tone (the AAC recording has two), not only the reported worst one.
  const channelDb = channelValues(result, "channelRmsDb");
  const channelHz = channelValues(result, "channelPeakHz");
  for (const [channel, hzOfChannel] of channelHz.entries()) {
    expect(
      isTone(hzOfChannel, channelDb[channel]!, hz),
      `channel ${channel} of ${JSON.stringify(result.fields)}`,
    ).toBe(true);
  }
}
function expectSilence(result: Line): void {
  expect(result.values.status).toBe("ok");
  // Exact digital silence is -200 dB. The host microphone would never be this quiet.
  expect(Number(result.values.rmsDb)).toBeLessThan(-100);
  expect(Number(result.values.peakHz)).toBe(0);
  for (const db of channelValues(result, "channelRmsDb")) expect(db).toBeLessThan(-100);
  for (const hz of channelValues(result, "channelPeakHz")) expect(hz).toBe(0);
}
/**
 * When the recording ran, in nanoseconds of CLOCK_UPTIME_RAW. Every app of a Simulator is a
 * process of the host, so the windows of two apps are on one clock. The values do not fit a
 * JavaScript number without loss, so they stay BigInt.
 */
interface RecordingWindow {
  startNs: bigint;
  stopNs: bigint;
  /**
   * The part of the window with no audio in the file. AVAudioRecorder takes some hundred
   * milliseconds to start its input, and the window does not say where that time is.
   */
  slackNs: bigint;
}
function recordingWindow(result: Line): RecordingWindow {
  const detail = JSON.stringify(result.fields);
  expect(result.values.startNs, detail).toMatch(/^[1-9]\d*$/);
  expect(result.values.stopNs, detail).toMatch(/^[1-9]\d*$/);
  const startNs = BigInt(result.values.startNs!);
  const stopNs = BigInt(result.values.stopNs!);
  expect(stopNs, detail).toBeGreaterThan(startNs);
  const audioSeconds = Number(result.values.seconds);
  expect(audioSeconds, detail).toBeGreaterThan(0);
  const slackNs = stopNs - startNs - BigInt(Math.round(audioSeconds * 1e9));
  return { startNs, stopNs, slackNs: slackNs > 0n ? slackNs : 0n };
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
let springboard = "";

beforeAll(async () => {
  if (!ready) return;
  scratch = mkdtempSync(join(tmpdir(), "serve-sim-mic-lifecycle-"));
  stateDir = useTempStateDir();
  wav1000 = tone(1000);
  wav660 = tone(660);
  wavTwoTone = twoTone(
    REPLAY_SPEC.firstHz,
    REPLAY_SPEC.firstSec,
    REPLAY_SPEC.secondHz,
    REPLAY_SPEC.secondSec,
  );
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
  springboard = springboardPid(udid!);
}, 280_000);

afterAll(async () => {
  try {
    clearRegisteredCapabilities();
    if (ready) {
      try {
        await releaseCapabilityOwnership(udid!, "mic", process.pid);
      } finally {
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
      }
      expect(readInsert(udid!)).toBe("");
    }
  } finally {
    clearRegisteredCapabilities();
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    stateDir?.restore();
  }
}, 280_000);

describe.skipIf(!ready)("device-wide mic lifecycle", () => {
  // Awaited: 30 s (applyDefaultCapabilities) + 1 s + 30 s (record) = 61 s. Blocking: 1 launch (2)
  // and the `finally` (2) = 80 s, `readInsert` 30 s, `springboardPid` 60 s. With 10 s: 241 s.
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
      expect(springboardPid(udid!)).toBe(springboard);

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
  }, 401_000);

  // Awaited: 2 records of 30 s = 60 s. Blocking: enable (1), 2 launches (4), and the `finally`
  // (2) = 140 s. With 10 s: 210 s.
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
  }, 530_000);

  // Awaited: 3 records of 30 s = 90 s. Blocking: enable (1), 3 launches (6), and the `finally`
  // (2) = 180 s. With 10 s: 280 s.
  test("RemoteIO, VoiceProcessingIO and AudioQueue record a file tone at its frequency and level", async () => {
    try {
      cli(["enable", "--file", wav1000, "--loop"]);
      for (const mode of ["remoteio", "vpio", "queue"]) {
        const result = await record(APP, ["-mode", mode, "-rate", "44100", "-seconds", "1.5"]);
        expect(result.fields[1]).toBe(mode);
        expectTone(result, 1000);
        expectHealthyHooks(APP);
      }
    } finally {
      try {
        cli(["disable"]);
      } finally {
        terminate(APP);
      }
    }
  }, 600_000);

  // Awaited: 30 s (applyDefaultCapabilities) + 25 s + 30 s + 30 s + 5 s + 45 s = 165 s. Blocking:
  // enable (1), 1 launch (2), 3 changes (3), and the `finally` (2) = 160 s. With 10 s: 335 s.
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
      const change = async (
        after: number,
        waitTimeoutMs: number,
        args: string[],
        afterChange?: () => Promise<void>,
      ) => {
        await waitFor(() => results(APP).length >= after, {
          timeoutMs: waitTimeoutMs,
          message: () => `expected ${after} results in ${JSON.stringify(lines(APP))}`,
        });
        cli(args);
        if (afterChange) await afterChange();
        // The change must finish before the run after the next one starts, or that run would
        // still hear the old source.
        expect(started(after + 2), JSON.stringify(lines(APP))).toBe(false);
      };
      await change(1, 25_000, ["switch", "file", wav660, "--loop"]);
      await change(3, 30_000, ["disable"]);
      // The session still owns the mic, so disable stops only the feed.
      expect(isCapabilityEnabled(udid!, "mic")).toBe(true);
      expect((await readMicStatus(udid!)).alive).toBe(false);
      // Wait for the already-running app to discover the replacement helper's new shm ring.
      await change(5, 30_000, ["enable", "--file", wav1000, "--loop"], async () => {
        await waitFor(async () => ((await readMicStatus(udid!)).hookHealth?.appCount ?? 0) >= 1, {
          timeoutMs: 5_000,
          message: "expected running app to re-attach to the new mic helper ring",
        });
      });
      // Only 2 runs (about 17 s) remain after run 5.
      await waitForDone(APP, pid, 45_000);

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
  }, 975_000);

  // Awaited: 60 s (the two launches, at the same time) + 30 s (the two waits, at the same time)
  // = 90 s. Blocking: enable (1), 2 prepareLaunch (2), and the `finally` (3) = 120 s,
  // `springboardPid` 60 s. With 10 s: 280 s.
  test("two apps that record at once both get the whole feed", async () => {
    try {
      cli(["enable", "--file", wav660, "--loop"]);
      prepareLaunch(APP);
      prepareLaunch(SECOND_APP);
      const args = [...RECORDER, "-seconds", OVERLAP_CLIP_SECONDS];
      // The two launches run at the same time: one blocking launch after the other can take
      // longer than a clip on a loaded machine.
      const pids = await Promise.all([
        launchWithoutBlocking(APP, args),
        launchWithoutBlocking(SECOND_APP, args),
      ]);
      await Promise.all([
        waitForDone(APP, pids[0]!, 30_000),
        waitForDone(SECOND_APP, pids[1]!, 30_000),
      ]);
      const windows = [APP, SECOND_APP].map((app) => {
        const runs = results(app);
        expect(runs).toHaveLength(1);
        expectTone(runs[0]!, 660);
        expectHealthyHooks(app);
        return recordingWindow(runs[0]!);
      });
      // The two recordings must be in progress at the same time, or this test proves nothing
      // about two readers of one ring. `appCount` below also counts an app that stopped.
      // @ref LLP 0026#ios — rule 5: each app has its own read cursor
      const [first, second] = windows as [RecordingWindow, RecordingWindow];
      const laterStartNs = first.startNs > second.startNs ? first.startNs : second.startNs;
      const earlierStopNs = first.stopNs < second.stopNs ? first.stopNs : second.stopNs;
      // The least audio that both files have from the same time: the common part of the two
      // windows, less the part of each window that has no audio.
      const sharedAudioNs = earlierStopNs - laterStartNs - first.slackNs - second.slackNs;
      expect(
        sharedAudioNs,
        `the two ${OVERLAP_CLIP_SECONDS} s recordings must have 1 s or more of audio from the same time: ${JSON.stringify(
          windows,
          (_key, value) => (typeof value === "bigint" ? value.toString() : value),
        )}`,
      ).toBeGreaterThanOrEqual(SECOND_NS);
      const status = await readMicStatus(udid!);
      expect(status.hookHealth?.appCount).toBeGreaterThanOrEqual(2);
      expect(status.hookHealthError).toBeUndefined();
      expect(springboardPid(udid!)).toBe(springboard);
    } finally {
      try {
        cli(["disable"]);
      } finally {
        terminate(APP);
        terminate(SECOND_APP);
      }
    }
  }, 600_000);

  // Awaited: 2 s + 25 s + 5 s + 1.2 s + 25 s + 25 s + 5 s + 15 s + 0.2 s + 3 s + 30 s = 136.4 s.
  // Blocking: enable (1), 4 launches (8), play (1), and the `finally` (2) = 240 s. With 10 s:
  // 386.4 s.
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
      expectTone(await record(APP, [...RECORDER, "-seconds", "1.1"], 25_000), 1000);
      expectHealthyHooks(APP);

      // Once the app stops recording, playback pauses and holds position instead of running to EOF.
      await waitFor(async () => (await readMicStatus(udid!)).playbackState === "armed", {
        timeoutMs: 5_000,
        message: "expected file playback to pause back to armed after recording stopped",
      });
      const paused = await readMicStatus(udid!);
      expect(paused.connected).toBe(false);
      const pausedFrame = paused.writeFrame ?? 0;
      expect(pausedFrame).toBeGreaterThan(0);
      await Bun.sleep(1_200);
      expect((await readMicStatus(udid!)).writeFrame).toBe(pausedFrame);

      // Second recording resumes from the paused position -> full-level 500 Hz second half.
      expectTone(await record(APP, [...RECORDER, "-seconds", "2.0"], 25_000), 500);

      // Finish the remaining clip so the non-looping file reaches EOF cleanly.
      await record(APP, [...RECORDER, "-seconds", "2.0"], 25_000);
      await waitFor(async () => (await readMicStatus(udid!)).playbackState === "ended", {
        timeoutMs: 5_000,
        message: "expected non-looping file to reach ended state after finishing",
      });

      // `serve-sim mic play` replays the ended file from frame 0 at once without waiting for an
      // app. Record one continuous RemoteIO clip across `mic play` and analyze the CAF samples
      // directly so there is no inter-run priming silence and any start offset > 150 ms fails.
      const beforePlay = (await readMicStatus(udid!)).writeFrame ?? 0;
      const replayPid = launch(APP, [
        "-mode",
        "remoteio",
        "-rate",
        "44100",
        "-seconds",
        REPLAY_RUN_SECONDS,
      ]);
      // The fixture writes its `input` line when the RemoteIO unit has given it the first
      // frames, so after this wait the recording reads the feed. `ioProcWrapCount` of the
      // status does not show that: it changes when the IOProc is registered, which is before
      // the first input callback.
      await waitFor(
        () => lines(APP).some((line) => line.kind === "input" && line.values.pid === replayPid),
        {
          timeoutMs: 15_000,
          message: () => `expected the input line of the replay in ${JSON.stringify(lines(APP))}`,
        },
      );
      // The analysis needs more than 50 ms of silence before the sound.
      await Bun.sleep(200);
      const playOut = JSON.parse(cli(["play"])) as {
        ok?: boolean;
        playbackState?: string;
        connected?: boolean;
      };
      expect(playOut.ok).toBe(true);
      expect(playOut.playbackState).toBe("playing");
      expect(playOut.connected).toBe(true);
      await waitFor(async () => ((await readMicStatus(udid!)).writeFrame ?? 0) > beforePlay, {
        timeoutMs: 3_000,
        message: "expected mic play to advance writeFrame",
      });
      await waitForDone(APP, replayPid, 30_000);

      const replayRuns = results(APP);
      const replayDetail = JSON.stringify(replayRuns.map((run) => run.fields));
      expect(replayRuns, replayDetail).toHaveLength(1);
      const replayRun = replayRuns[0]!;
      expect(replayRun.values.status, replayDetail).toBe("ok");
      expectHealthyHooks(APP);

      const replayIo = lines(APP)
        .filter((line) => line.kind === "io")
        .at(-1);
      expect(replayIo?.values.frames, replayDetail).toMatch(/^\d+$/);
      const cafPath = join(fixtureLog!.containerPath(APP)!, "Documents", replayRun.values.file!);
      expectTwoToneReplayCaf(
        cafPath,
        Number(replayRun.values.frames),
        Number(replayIo!.values.frames),
      );
    } finally {
      try {
        cli(["disable"]);
      } finally {
        terminate(APP);
      }
    }
  }, 707_000);

  // Awaited: 2 records of 30 s = 60 s. Blocking: enable (1), 3 refused calls (3), 2 launches (4),
  // switch (1), and the `finally` (2) = 220 s. With 10 s: 290 s.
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
  }, 770_000);
});

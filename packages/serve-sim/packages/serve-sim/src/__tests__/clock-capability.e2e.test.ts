import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { existsSync, readFileSync, rmSync } from "fs";
import { dirname, join } from "path";

import { e2eDevice, requireE2E } from "./e2e-preconditions";
import { installLaunchFixtureCopy } from "./launch-fixture-copy";
import { changePostProblems, sharedPostUnchecked, type ChangePosts } from "./time-change-posts";
import { HOST_CLOCK } from "../clock";
import { clockDylib, clockFile } from "../clock-capability";
import {
  armCapabilityLoader,
  capabilityConfigPath,
  capabilityLoaderPath,
  clearLaunchState,
  releaseSessionSync,
  removeCapabilityLoader,
} from "../capabilities";
import { HOST_TIME_ZONE } from "../time-zone";
import { writeClock, writeTimeZone } from "../ui-settings";

// Proves the part no unit test can: an app that is already running sees another date and time,
// in the same process, from Foundation, libc and JavaScriptCore alike, and gets it back.

const DIST = join(import.meta.dir, "../../dist/capability-loader");
const FIXTURE = join(DIST, "ServeSimLaunchFixture.app");
const APP = "dev.expo.serve-sim.launch-fixture";
// A copy of the fixture, so two apps that carry the clock image each record what they see.
const SECOND_APP = `${APP}.second`;
const SPRINGBOARD = "com.apple.SpringBoard";
// 2030-01-01T00:00:00Z, in seconds.
const TARGET = Date.UTC(2030, 0, 1) / 1000;

const udid = e2eDevice();
const ready =
  udid !== null &&
  existsSync(FIXTURE) &&
  existsSync(capabilityLoaderPath()) &&
  existsSync(clockDylib());
requireE2E("clock capability (needs the built loader, dylib and launch fixture)", ready);

function simctl(args: string[]): string {
  return execFileSync("xcrun", ["simctl", ...args], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  });
}

function terminate(app = APP): void {
  try {
    simctl(["terminate", udid!, app]);
  } catch {}
}

function launch(app = APP): number {
  const output = simctl(["launch", "--terminate-running-process", udid!, app, "--clock-test"]);
  const pid = Number(output.trim().match(/:\s*(\d+)$/)?.[1]);
  if (!Number.isSafeInteger(pid)) throw new Error(`No fixture PID in simctl response: ${output}`);
  return pid;
}

interface RunningApp {
  app: string;
  pid: number;
}

/** Brings an app that runs to the foreground, in the same process. */
function foreground({ app, pid }: RunningApp): void {
  const output = simctl(["launch", udid!, app, "--clock-test"]);
  if (Number(output.trim().match(/:\s*(\d+)$/)?.[1]) !== pid) {
    throw new Error(`${app} no longer runs as ${pid}; simctl launch: ${output.trim()}`);
  }
}

/**
 * iOS ends the background time of an app after a while, and then the app records nothing. So
 * right before a change, the app in the background comes to the foreground and goes back: it
 * starts a new background task.
 */
function newBackgroundTask(background: RunningApp, front: RunningApp): void {
  foreground(background);
  foreground(front);
}

function jobPid(label: string): number | null {
  for (const line of simctl(["spawn", udid!, "launchctl", "list"]).split("\n")) {
    const [pid, , job = ""] = line.split("\t");
    if (job === label) return Number(pid) || null;
  }
  return null;
}

interface ClockRecord {
  pid: number;
  /** Seconds since 1970, from Foundation, libc and JavaScriptCore. */
  foundation: number;
  libc: number;
  script: number;
  clockNotes: number;
  /** UIKit's significant time change notifications. */
  significant: number;
  /** Darwin significant time changes that reached the app. */
  darwin: number;
  /** When the fixture first saw this record: host uptime, in ms. */
  at: number;
}

function fixtureLog(app: string): string {
  const container = simctl(["get_app_container", udid!, app, "data"]).trim();
  return join(container, "Documents/launches.tsv");
}

/** The fixture's log in an app's container, as rows of tab-separated fields. */
function fixtureRows(app = APP): string[][] {
  try {
    return readFileSync(fixtureLog(app), "utf-8")
      .split("\n")
      .map((line) => line.split("\t"));
  } catch {
    return [];
  }
}

function clockRecords(app = APP, rows = fixtureRows(app)): ClockRecord[] {
  return rows
    .filter(([kind]) => kind === "clock")
    .map(([, pid, detail = ""]) => {
      const [foundation, libc, script, clockNotes, significant, darwin, at] = detail
        .split("|")
        .map(Number);
      return {
        pid: Number(pid),
        foundation: foundation!,
        libc: libc!,
        script: script!,
        clockNotes: clockNotes!,
        significant: significant!,
        darwin: darwin!,
        at: at!,
      };
    });
}

/** A process's records, oldest first. */
function processClocks(pid: number, app = APP, rows = fixtureRows(app)): ClockRecord[] {
  return clockRecords(app, rows).filter((record) => record.pid === pid);
}

function lastClock(pid: number, app = APP): ClockRecord | undefined {
  return processClocks(pid, app).at(-1);
}

/**
 * The cause when iOS ended the background task of a fixture process: it suspends the process,
 * which then applies no change and counts no post until it is in the foreground again.
 */
function backgroundExpired(pid: number, app: string, rows: string[][]): string | null {
  const expired = rows.some(
    ([kind, owner, detail]) =>
      kind === "background" && Number(owner) === pid && detail === "expired",
  );
  return expired ? `fixture ${pid} (${app}) ran out of background time, so iOS suspended it` : null;
}

async function waitForClock(
  pid: number,
  match: (record: ClockRecord) => boolean,
  app = APP,
): Promise<ClockRecord> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const rows = fixtureRows(app);
    const found = processClocks(pid, app, rows).at(-1);
    if (found && match(found)) return found;
    const last = `last record: ${JSON.stringify(found ?? null)}`;
    const expired = backgroundExpired(pid, app, rows);
    if (expired) throw new Error(`${expired} before it matched; ${last}`);
    if (Date.now() >= deadline) throw new Error(`fixture ${pid} never matched; ${last}`);
    await Bun.sleep(250);
  }
}

/** What an app recorded of one change. */
interface ClockChange {
  before: ClockRecord;
  /** The first record with the new time: what the app had counted when it applied the time. */
  applied: ClockRecord;
  after: ClockRecord;
}

/**
 * Makes a clock change and returns what each app recorded of it, once each app got a post after
 * its own apply and no more posts came. `reached` tells a record with the new time.
 */
async function clockChange(
  apps: RunningApp[],
  reached: (record: ClockRecord) => boolean,
  write: () => Promise<void>,
): Promise<ClockChange[]> {
  const before = apps.map(({ app, pid }) => lastClock(pid, app)!);
  await write();
  const applied: ClockRecord[] = [];
  for (const [index, { app, pid }] of apps.entries()) {
    const since = before[index]!.at;
    const isNew = (r: ClockRecord) => reached(r) && r.at > since;
    await waitForClock(pid, isNew, app);
    const first = processClocks(pid, app).find(isNew)!;
    // Each app must get a post after its own apply.
    await waitForClock(pid, (r) => r.darwin > first.darwin, app);
    applied.push(first);
  }
  // Long enough for a post from another app to arrive late.
  await Bun.sleep(3_000);
  return apps.map(({ app, pid }, index) => {
    const rows = fixtureRows(app);
    const expired = backgroundExpired(pid, app, rows);
    if (expired) throw new Error(`${expired} while posts could still come`);
    const after = processClocks(pid, app, rows).at(-1)!;
    return { before: before[index]!, applied: applied[index]!, after };
  });
}

/** What the apps recorded of the posts of one change, for time-change-posts.ts. */
function recordedPosts(apps: RunningApp[], changes: ClockChange[]): ChangePosts[] {
  return changes.map(({ before, applied, after }, index) => ({
    app: apps[index]!.app,
    before: before.darwin,
    applied: applied.darwin,
    appliedAt: applied.at,
    after: after.darwin,
  }));
}

/** The rules for the posts of one change (time-change-posts.ts), on what the apps recorded. */
function postProblems(apps: RunningApp[], changes: ClockChange[]): string[] {
  return changePostProblems(recordedPosts(apps, changes));
}

const WAITS = ["wait-condition", "wait-walltime", "wait-walltime-now", "wait-walltime-timespec"];

/** How long each wall-clock deadline of 300 ms took in the fixture, by kind. */
function waitRecords(pid: number, rows = fixtureRows(APP)): Record<string, number[]> {
  return Object.fromEntries(
    WAITS.map((kind) => [
      kind,
      rows.filter(([k, p]) => k === kind && Number(p) === pid).map(([, , ms]) => Number(ms)),
    ]),
  );
}

/**
 * The fixture probes its deadlines at launch and after each clock change. A deadline is turned
 * real when it is made, so every probe takes its real 300 ms, even one made during a change.
 */
async function expectRealDeadlines(pid: number, probes: number): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const rows = fixtureRows(APP);
    const waits = waitRecords(pid, rows);
    if (WAITS.every((kind) => waits[kind]!.length >= probes)) {
      const unreal = WAITS.flatMap((kind) =>
        waits[kind]!.filter((ms) => ms < 250 || ms >= 1500).map((ms) => `${kind} ${ms} ms`),
      );
      expect(unreal).toEqual([]);
      return;
    }
    const expired = backgroundExpired(pid, APP, rows);
    if (expired)
      throw new Error(`${expired} before its deadlines expired: ${JSON.stringify(waits)}`);
    if (Date.now() >= deadline) {
      throw new Error(`a wall deadline never expired in ${pid}: ${JSON.stringify(waits)}`);
    }
    await Bun.sleep(250);
  }
}

/** The probe count once no probe has finished for 2 s, all of them real so far. */
async function settledProbes(pid: number): Promise<number> {
  const count = () => {
    const rows = fixtureRows(APP);
    const expired = backgroundExpired(pid, APP, rows);
    if (expired) throw new Error(`${expired} while its probes settled`);
    return Math.min(...WAITS.map((kind) => waitRecords(pid, rows)[kind]!.length));
  };
  let last = -1;
  while (count() !== last) {
    last = count();
    await Bun.sleep(2_000);
  }
  await expectRealDeadlines(pid, last);
  return last;
}

/** Within a minute after `at`, from all three clocks. */
const near = (at: number) => (record: ClockRecord) =>
  [record.foundation, record.libc, record.script].every(
    (seconds) => seconds >= at - 5 && seconds <= at + 60,
  );
const now = () => Date.now() / 1000;

function resetState(): void {
  clearLaunchState(udid!);
  try {
    rmSync(capabilityConfigPath(udid!));
  } catch {}
  // The whole directory: the first set on a device must create it before any dylib watches it.
  rmSync(dirname(clockFile(udid!)), { recursive: true, force: true });
}

/** Each app's fixture log goes, so a test reads only the launches it made. */
function clearFixtureLogs(): void {
  for (const app of [APP, SECOND_APP]) {
    try {
      rmSync(fixtureLog(app), { force: true });
    } catch {}
  }
}

describe.skipIf(!ready)("clock capability on a real simulator", () => {
  beforeAll(async () => {
    terminate();
    resetState();
    for (const app of [APP, SECOND_APP]) {
      try {
        simctl(["uninstall", udid!, app]);
      } catch {}
    }
    simctl(["install", udid!, FIXTURE]);
    installLaunchFixtureCopy(udid!, FIXTURE, SECOND_APP);
    // What a session does first: arm the loader, so this process owns the capability and
    // the fixture launches carrying it.
    await armCapabilityLoader(udid!);
  }, 90_000);

  // A retry runs a test again after a failure, which can leave a time, another zone or no session
  // behind: the apps that the retry launches would start with them. So each test starts with no
  // fixture app and no fixture log, a session that owns the device, the host time and the host
  // zone.
  beforeEach(async () => {
    terminate();
    terminate(SECOND_APP);
    clearFixtureLogs();
    await armCapabilityLoader(udid!);
    await writeClock(udid!, HOST_CLOCK);
    await writeTimeZone(udid!, HOST_TIME_ZONE);
  }, 60_000);

  afterAll(async () => {
    terminate();
    terminate(SECOND_APP);
    try {
      await writeClock(udid!, HOST_CLOCK);
      await writeTimeZone(udid!, HOST_TIME_ZONE);
    } catch {}
    await removeCapabilityLoader(udid!);
    resetState();
    for (const app of [APP, SECOND_APP]) {
      try {
        simctl(["uninstall", udid!, app]);
      } catch {}
    }
  }, 90_000);

  test("moves a running app's clock and back to the Mac's, in the same process", async () => {
    const springboard = jobPid(SPRINGBOARD);
    const pid = launch();
    const host = await waitForClock(pid, near(now()));
    // The launch probe first, so the next probe is the one after the change.
    await expectRealDeadlines(pid, 1);

    await writeClock(udid!, "2030-01-01T00:00:00Z");
    const shifted = await waitForClock(pid, near(TARGET));
    expect(shifted.clockNotes).toBeGreaterThan(host.clockNotes);
    // A later time must not hang a timed wait.
    await expectRealDeadlines(pid, 2);
    // What Calendar and other apps that keep their own time refresh on.
    const signalled = await waitForClock(pid, (r) => r.significant > host.significant);
    expect(near(TARGET)(signalled)).toBe(true);

    await writeClock(udid!, HOST_CLOCK);
    const back = await waitForClock(pid, (r) => r.clockNotes > signalled.clockNotes);
    expect(near(now())(back)).toBe(true);

    expect(clockRecords().some((r) => r.pid !== pid)).toBe(false);
    expect(jobPid(SPRINGBOARD)).toBe(springboard);
  }, 120_000);

  test("from one set time straight to an earlier one, timed waits keep their length", async () => {
    const pid = launch();
    await waitForClock(pid, near(now()));
    await writeClock(udid!, "2030-01-01T00:00:00Z");
    await waitForClock(pid, near(TARGET));
    // Each change probes more than once (its own notifications), so count after they settle.
    const before = await settledProbes(pid);
    // An earlier time must not end a timed wait at once.
    await writeClock(udid!, "2020-01-01T00:00:00Z");
    await waitForClock(pid, near(Date.UTC(2020, 0, 1) / 1000));
    await expectRealDeadlines(pid, before + 1);
    await writeClock(udid!, HOST_CLOCK);
  }, 120_000);

  test("an app launched after the change starts at the new time", async () => {
    await writeClock(udid!, "2030-01-01T00:00:00Z");
    const pid = launch();
    await waitForClock(pid, near(TARGET));
    // From +load, before the main queue runs: only the image inserted at exec moves it.
    const atLoad = fixtureRows().find(([kind, p]) => kind === "clock-load" && Number(p) === pid);
    const seconds = Number(atLoad?.[2]);
    expect(seconds >= TARGET - 5 && seconds <= TARGET + 60).toBe(true);
    await writeClock(udid!, HOST_CLOCK);
  }, 120_000);

  test("when the session ends, a running app returns to the host time", async () => {
    await writeClock(udid!, "2030-01-01T00:00:00Z");
    const pid = launch();
    const shifted = await waitForClock(pid, near(TARGET));
    // What a session does when it exits: it releases its records and, as the last owner,
    // takes the loader and its config away.
    releaseSessionSync(udid!, process.pid, () => {});
    const back = await waitForClock(pid, (r) => r.clockNotes > shifted.clockNotes);
    expect(near(now())(back)).toBe(true);
    // The next test needs a session again.
    await armCapabilityLoader(udid!);
  }, 120_000);

  test("reads a time without a zone in the simulator's zone", async () => {
    await writeTimeZone(udid!, "Asia/Tokyo");
    // 09:00 in Tokyo is midnight UTC.
    await writeClock(udid!, "2030-01-01T09:00");
    await waitForClock(launch(), near(TARGET));
    await writeClock(udid!, HOST_CLOCK);
    await writeTimeZone(udid!, HOST_TIME_ZONE);
  }, 120_000);

  // iOS posts one significant time change for each change. Every app that carries the clock image
  // applies a change. The apps that apply it before its post goes out share that post, and an app
  // that applies it later claims one more. As for the time zone, each app must get a post after
  // its own apply: on an iOS 26.5 simulator, a Calendar that applied a zone change after the only
  // post kept the old day and time. Both apps must also count the same posts: at most one post for
  // each app, and one post in all when the apps apply the change less than 150 ms apart. Here both
  // apps get each change from the same write, so the test needs one shared post. Two posts can be
  // right when the apps apply the change further apart, but images that each post the change give
  // the same counts. So two posts then are a setup error.
  test("two apps that carry the image each get a post after their apply, one when they apply together", async () => {
    // A session with no clock record yet: both apps load the image with the first time and apply
    // it at load, then follow the offset file.
    terminate();
    terminate(SECOND_APP);
    await removeCapabilityLoader(udid!);
    resetState();
    await armCapabilityLoader(udid!);
    // The app launched first runs on in the background, as the fixture asks for background time.
    const background = { app: APP, pid: launch(APP) };
    const front = { app: SECOND_APP, pid: launch(SECOND_APP) };
    const apps = [background, front];
    for (const { app, pid } of apps) await waitForClock(pid, near(now()), app);
    // A post for an earlier change may still be on its way.
    await Bun.sleep(1_000);
    for (const [value, at] of [
      ["2030-01-01T00:00:00Z", () => TARGET],
      [HOST_CLOCK, now],
    ] as const) {
      newBackgroundTask(background, front);
      const reached = (r: ClockRecord) => near(at())(r);
      const changes = await clockChange(apps, reached, () => writeClock(udid!, value));
      expect(postProblems(apps, changes)).toEqual([]);
      const unchecked = sharedPostUnchecked(recordedPosts(apps, changes));
      if (unchecked) {
        throw new Error(
          `The test could not set up a shared post for ${value}: ${unchecked}. ` +
            `Records: ${JSON.stringify(changes)}`,
        );
      }
      // Apps observe UIKit's notification, which comes for a post after the change.
      const notified = changes.map(({ before, after }) => after.significant > before.significant);
      expect(notified).toEqual([true, true]);
    }
  }, 120_000);
});

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { existsSync, readFileSync, rmSync } from "fs";
import { join } from "path";

import { e2eDevice, requireE2E } from "./e2e-preconditions";
import { installLaunchFixtureCopy } from "./launch-fixture-copy";
import { changePostProblems, sharedPostUnchecked, type ChangePosts } from "./time-change-posts";
import {
  armCapabilityLoader,
  capabilityConfigPath,
  capabilityLoaderPath,
  clearLaunchState,
  removeCapabilityLoader,
} from "../capabilities";
import { setTimeZoneCapability, timeZoneDylib, timeZoneFile } from "../time-zone-capability";
import { HOST_TIME_ZONE } from "../time-zone";
import { writeTimeZone } from "../ui-settings";

// Proves the part no unit test can: a zone change reaches an app that is already
// running, in the same process, with SpringBoard left alone. The fixture records
// what it sees itself, from Foundation and from libc.

const DIST = join(import.meta.dir, "../../dist/capability-loader");
const FIXTURE = join(DIST, "ServeSimLaunchFixture.app");
const APP = "dev.expo.serve-sim.launch-fixture";
// A copy of the fixture, so two apps that carry the dylib each record what they see.
const SECOND_APP = `${APP}.second`;
const SPRINGBOARD = "com.apple.SpringBoard";

const udid = e2eDevice();
const ready =
  udid !== null &&
  existsSync(FIXTURE) &&
  existsSync(capabilityLoaderPath()) &&
  existsSync(timeZoneDylib());
requireE2E("time-zone capability (needs the built loader, dylib and launch fixture)", ready);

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
  const output = simctl(["launch", "--terminate-running-process", udid!, app, "--time-zone-test"]);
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
  const output = simctl(["launch", udid!, app, "--time-zone-test"]);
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

interface ZoneRecord {
  pid: number;
  name: string;
  offset: number;
  notes: number;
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

function zoneRecords(app = APP, rows = fixtureRows(app)): ZoneRecord[] {
  return rows
    .filter(([kind]) => kind === "tz")
    .map(([, pid, detail = ""]) => {
      const [name = "", offset = "", notes = "", significant = "", darwin = "", at = ""] =
        detail.split("|");
      return {
        pid: Number(pid),
        name,
        offset: Number(offset),
        notes: Number(notes),
        significant: Number(significant),
        darwin: Number(darwin),
        at: Number(at),
      };
    });
}

/** A process's records, oldest first. */
function processZones(pid: number, app = APP, rows = fixtureRows(app)): ZoneRecord[] {
  return zoneRecords(app, rows).filter((record) => record.pid === pid);
}

function lastZone(pid: number, app = APP): ZoneRecord | undefined {
  return processZones(pid, app).at(-1);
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

async function waitForZone(
  pid: number,
  match: (record: ZoneRecord) => boolean,
  app = APP,
): Promise<ZoneRecord> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const rows = fixtureRows(app);
    const found = processZones(pid, app, rows).at(-1);
    if (found && match(found)) return found;
    const last = `last record: ${JSON.stringify(found ?? null)}`;
    const expired = backgroundExpired(pid, app, rows);
    if (expired) throw new Error(`${expired} before it matched; ${last}`);
    if (Date.now() >= deadline) throw new Error(`fixture ${pid} never matched; ${last}`);
    await Bun.sleep(250);
  }
}

/** What an app recorded of one change. */
interface ZoneChange {
  before: ZoneRecord;
  /** The first record with the new zone: what the app had counted when it applied the zone. */
  applied: ZoneRecord;
  after: ZoneRecord;
}

/**
 * Makes a zone change and returns what each app recorded of it, once each app got a post after
 * its own apply and no more posts came.
 */
async function zoneChange(
  apps: RunningApp[],
  zone: string,
  write: () => Promise<void>,
): Promise<ZoneChange[]> {
  const before = apps.map(({ app, pid }) => lastZone(pid, app)!);
  await write();
  const applied: ZoneRecord[] = [];
  for (const [index, { app, pid }] of apps.entries()) {
    const since = before[index]!.at;
    const isNew = (r: ZoneRecord) => r.name === zone && r.at > since;
    await waitForZone(pid, isNew, app);
    const first = processZones(pid, app).find(isNew)!;
    // Each app must get a post after its own apply.
    await waitForZone(pid, (r) => r.darwin > first.darwin, app);
    applied.push(first);
  }
  // Long enough for a post from another app to arrive late.
  await Bun.sleep(3_000);
  return apps.map(({ app, pid }, index) => {
    const rows = fixtureRows(app);
    const expired = backgroundExpired(pid, app, rows);
    if (expired) throw new Error(`${expired} while posts could still come`);
    const after = processZones(pid, app, rows).at(-1)!;
    return { before: before[index]!, applied: applied[index]!, after };
  });
}

/** What the apps recorded of the posts of one change, for time-change-posts.ts. */
function recordedPosts(apps: RunningApp[], changes: ZoneChange[]): ChangePosts[] {
  return changes.map(({ before, applied, after }, index) => ({
    app: apps[index]!.app,
    before: before.darwin,
    applied: applied.darwin,
    appliedAt: applied.at,
    after: after.darwin,
  }));
}

/** The rules for the posts of one change (time-change-posts.ts), on what the apps recorded. */
function postProblems(apps: RunningApp[], changes: ZoneChange[]): string[] {
  return changePostProblems(recordedPosts(apps, changes));
}

function resetState(): void {
  clearLaunchState(udid!);
  try {
    rmSync(capabilityConfigPath(udid!));
  } catch {}
  try {
    rmSync(timeZoneFile(udid!));
  } catch {}
}

/** Each app's fixture log goes, so a test reads only the launches it made. */
function clearFixtureLogs(): void {
  for (const app of [APP, SECOND_APP]) {
    try {
      rmSync(fixtureLog(app), { force: true });
    } catch {}
  }
}

describe.skipIf(!ready)("time-zone capability on a real simulator", () => {
  beforeAll(async () => {
    terminate();
    await writeTimeZone(udid!, HOST_TIME_ZONE);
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

  // A retry runs a test again after a failure, which can leave another zone in launchd: the apps
  // that the retry launches would start in that zone, and writing it again would change nothing.
  // So each test starts with no fixture app and no fixture log, a session that owns the device,
  // and the host zone.
  beforeEach(async () => {
    terminate();
    terminate(SECOND_APP);
    clearFixtureLogs();
    await armCapabilityLoader(udid!);
    await writeTimeZone(udid!, HOST_TIME_ZONE);
  }, 60_000);

  afterAll(async () => {
    terminate();
    terminate(SECOND_APP);
    try {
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

  test("switches a running app between zones and back to host, in the same process", async () => {
    const springboard = jobPid(SPRINGBOARD);
    const pid = launch();
    const host = await waitForZone(pid, () => true);

    await writeTimeZone(udid!, "Asia/Tokyo");
    // Apps such as Calendar keep their own zone until a significant time change, so it must
    // arrive after the apply: the first record that counts it already names the new zone.
    const signalled = (r: ZoneRecord) => r.pid === pid && r.significant > host.significant;
    await waitForZone(pid, signalled);
    const tokyo = zoneRecords().find(signalled)!;
    expect(tokyo.name).toBe("Asia/Tokyo");
    // Tokyo has no daylight saving, so libc's offset is fixed.
    expect(tokyo.offset).toBe(9 * 3600);
    expect(tokyo.notes).toBeGreaterThan(host.notes);

    await writeTimeZone(udid!, "UTC");
    const utc = await waitForZone(pid, (r) => r.offset === 0 && r.name !== "Asia/Tokyo");
    expect(utc.notes).toBeGreaterThan(tokyo.notes);

    await writeTimeZone(udid!, HOST_TIME_ZONE);
    const back = await waitForZone(pid, (r) => r.notes > utc.notes);
    expect(back.name).toBe(host.name);
    expect(back.offset).toBe(host.offset);

    expect(zoneRecords().some((r) => r.pid !== pid)).toBe(false);
    expect(jobPid(SPRINGBOARD)).toBe(springboard);
  }, 120_000);

  test("an app launched after the change starts in the new zone", async () => {
    await writeTimeZone(udid!, "Asia/Tokyo");
    const pid = launch();
    const first = await waitForZone(pid, () => true);
    expect(first.name).toBe("Asia/Tokyo");
    expect(first.offset).toBe(9 * 3600);
    await writeTimeZone(udid!, HOST_TIME_ZONE);
  }, 120_000);

  test("resets an app in place when its zone was set before the owning session", async () => {
    const host = await waitForZone(launch(), () => true);
    terminate();
    await removeCapabilityLoader(udid!);
    resetState();

    await writeTimeZone(udid!, "Asia/Tokyo");
    await armCapabilityLoader(udid!);
    const pid = launch();
    const tokyo = await waitForZone(pid, (r) => r.name === "Asia/Tokyo");
    expect(tokyo.offset).toBe(9 * 3600);

    await writeTimeZone(udid!, HOST_TIME_ZONE);
    const back = await waitForZone(pid, (r) => r.notes > tokyo.notes);
    expect(back.name).toBe(host.name);
    expect(back.offset).toBe(host.offset);
  }, 120_000);

  test("after a reboot clears TZ, an app launched later keeps the host zone", async () => {
    const host = await waitForZone(launch(), () => true);
    await writeTimeZone(udid!, "Asia/Tokyo");
    // What a reboot does to launchd; the zone file and the session's record stay.
    simctl(["spawn", udid!, "launchctl", "unsetenv", "TZ"]);
    const pid = launch();
    await waitForZone(pid, () => true);
    // The dylib loads after launch, and the fixture records every change it sees.
    await Bun.sleep(3_000);
    const last = zoneRecords()
      .filter((record) => record.pid === pid)
      .at(-1);
    expect(last?.name).toBe(host.name);
    expect(last?.offset).toBe(host.offset);
    await writeTimeZone(udid!, HOST_TIME_ZONE);
  }, 120_000);

  // iOS posts one significant time change for each change. Every app that carries the dylib
  // applies a change. The apps that apply it before its post goes out share that post, and an app
  // that applies it later claims one more. Each app must get a post after its own apply: on an
  // iOS 26.5 simulator, a Calendar that applied a zone change after the only post kept the old day
  // and time. Both apps must also count the same posts: at most one post for each app, and one
  // post in all when the apps apply the change less than 150 ms apart. Here both apps get each
  // change from the same write, so the test needs one shared post. Two posts can be right when the
  // apps apply the change further apart, but dylibs that each post the change give the same
  // counts. So two posts then are a setup error.
  test("two apps that carry the dylib each get a post after their apply, one when they apply together", async () => {
    // A session with no zone capability yet: both apps load the dylib with the first change and
    // apply it at load, then follow the zone file.
    terminate();
    terminate(SECOND_APP);
    await removeCapabilityLoader(udid!);
    resetState();
    await armCapabilityLoader(udid!);
    // The app launched first runs on in the background, as the fixture asks for background time.
    const background = { app: APP, pid: launch(APP) };
    const front = { app: SECOND_APP, pid: launch(SECOND_APP) };
    const apps = [background, front];
    for (const { app, pid } of apps) await waitForZone(pid, () => true, app);
    // A post for an earlier change may still be on its way.
    await Bun.sleep(1_000);
    for (const zone of ["Asia/Tokyo", "Europe/Berlin"]) {
      newBackgroundTask(background, front);
      const changes = await zoneChange(apps, zone, () => writeTimeZone(udid!, zone));
      expect(postProblems(apps, changes)).toEqual([]);
      const unchecked = sharedPostUnchecked(recordedPosts(apps, changes));
      if (unchecked) {
        throw new Error(
          `The test could not set up a shared post for ${zone}: ${unchecked}. ` +
            `Records: ${JSON.stringify(changes)}`,
        );
      }
      // Apps observe UIKit's notification, which comes for a post after the change.
      const notified = changes.map(({ before, after }) => after.significant > before.significant);
      expect(notified).toEqual([true, true]);
    }
    await writeTimeZone(udid!, HOST_TIME_ZONE);
  }, 120_000);

  // An app that loads the dylib with the session's record applies a change at load, after the apps
  // that already carried the dylib, so after their post. The loader never unloads a dylib, so an
  // app keeps the one an earlier session loaded and applies each zone file write at once.
  test("an app that applies a change after its post went out still gets a post", async () => {
    terminate();
    terminate(SECOND_APP);
    await writeTimeZone(udid!, HOST_TIME_ZONE);
    await removeCapabilityLoader(udid!);
    resetState();
    await armCapabilityLoader(udid!);
    const carrier = { app: APP, pid: launch() };
    const host = await waitForZone(carrier.pid, () => true);
    await writeTimeZone(udid!, "Asia/Tokyo");
    await waitForZone(carrier.pid, (r) => r.name === "Asia/Tokyo");
    await writeTimeZone(udid!, HOST_TIME_ZONE);
    await waitForZone(carrier.pid, (r) => r.name === host.name);
    // The session ends; the first app keeps the dylib. The second app starts in a new session
    // with no zone record, so it loads the dylib only with the next change. The first app runs on
    // in the background.
    await removeCapabilityLoader(udid!);
    resetState();
    await armCapabilityLoader(udid!);
    const late = { app: SECOND_APP, pid: launch(SECOND_APP) };
    await waitForZone(late.pid, () => true, SECOND_APP);
    await Bun.sleep(1_000);
    newBackgroundTask(carrier, late);

    // The record reaches the config after the zone file. Held back by 3 s here, so the first app
    // applies the file and its post reaches the second app before that app loads the dylib.
    const apps = [carrier, late];
    const changes = await zoneChange(apps, "Asia/Tokyo", () =>
      writeTimeZone(udid!, "Asia/Tokyo", {
        setCapability: async (device, enabled) => {
          await Bun.sleep(3_000);
          await setTimeZoneCapability(device, enabled);
        },
      }),
    );
    const { before, applied } = changes[1]!;
    if (applied.darwin <= before.darwin) {
      throw new Error(
        `The test could not set up a late apply: ${SECOND_APP} applied the zone before the ` +
          `first app's post reached it. Records: ${JSON.stringify(changes)}`,
      );
    }
    // The first app's post, then one for the app that applied the change after it.
    expect(postProblems(apps, changes)).toEqual([]);
    await writeTimeZone(udid!, HOST_TIME_ZONE);
  }, 120_000);
});

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "fs";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { deviceSessionPid } from "../capability-files";
import { clearLaunchState, readLaunchState, writeLaunchState } from "../capabilities/runtime/state";
import { withLaunchStateLock } from "../capabilities/runtime/lock";
import { setTimeZoneCapability, timeZoneFile, writeTimeZoneFile } from "../time-zone-capability";

const UDID = "0F4E3A48-8F26-4A5D-9C7A-1B2C3D4E5F60";
let directory = "";
const previous = process.env.SERVE_SIM_STATE_DIR;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "capability-owner-"));
  process.env.SERVE_SIM_STATE_DIR = directory;
});

afterEach(() => {
  if (previous === undefined) delete process.env.SERVE_SIM_STATE_DIR;
  else process.env.SERVE_SIM_STATE_DIR = previous;
  rmSync(directory, { recursive: true, force: true });
});

const EXITED = 2147483647;

function capability(ownerPid: number | null) {
  return {
    name: "clipboard",
    dylib: "/x.dylib",
    scope: "allApps" as const,
    bundleId: null,
    ownerPid,
  };
}

test("a live session or capability owner owns it", () => {
  writeLaunchState(UDID, { sessionPids: [EXITED, process.pid], launchArgs: [], capabilities: {} });
  expect(deviceSessionPid(UDID)).toBe(process.pid);
  writeLaunchState(UDID, { launchArgs: [], capabilities: { clipboard: capability(process.pid) } });
  expect(deviceSessionPid(UDID)).toBe(process.pid);
});

test("no state, exited owners or persistent records leave it unowned", () => {
  expect(deviceSessionPid(UDID)).toBeNull();
  writeLaunchState(UDID, {
    sessionPids: [EXITED],
    launchArgs: [],
    capabilities: {
      clipboard: capability(EXITED),
      camera: { ...capability(null), name: "camera" },
    },
  });
  expect(deviceSessionPid(UDID)).toBeNull();
});

test("a session that exits before the lock is taken is never recorded as owner", async () => {
  const session = Bun.spawn(["sleep", "30"]);
  writeLaunchState(UDID, { sessionPids: [session.pid], launchArgs: [], capabilities: {} });
  let change: Promise<void> | undefined;
  // The session's teardown holds the device lock while the zone change waits for it.
  await withLaunchStateLock(UDID, async () => {
    change = setTimeZoneCapability(UDID, true);
    await Bun.sleep(100);
    session.kill();
    await session.exited;
    clearLaunchState(UDID);
  });
  await change;
  expect(readLaunchState(UDID)).toBeNull();
});

// The dylib applies the file on any change in its directory, so only the rename may touch it.
test("writes the zone file through a temp file outside the watched directory", () => {
  const rename = spyOn(fs, "renameSync");
  try {
    writeTimeZoneFile(UDID, "Asia/Tokyo");
    const [from, to] = rename.mock.calls[0]!.map(String);
    expect(to).toBe(timeZoneFile(UDID));
    expect(dirname(from!)).toBe(directory);
  } finally {
    rename.mockRestore();
  }
  expect(readFileSync(timeZoneFile(UDID), "utf8")).toBe("Asia/Tokyo\n");
  expect(readdirSync(dirname(timeZoneFile(UDID)))).toEqual(["zone"]);
});

test("makes an existing default state directory private before writing a capability file", () => {
  const previousTemp = process.env.TMPDIR;
  delete process.env.SERVE_SIM_STATE_DIR;
  process.env.TMPDIR = directory;
  try {
    const defaultState = join(directory, "serve-sim");
    mkdirSync(defaultState);
    chmodSync(defaultState, 0o755);

    writeTimeZoneFile(UDID, "Asia/Tokyo");

    expect(statSync(defaultState).mode & 0o777).toBe(0o700);
    expect(readFileSync(timeZoneFile(UDID), "utf8")).toBe("Asia/Tokyo\n");
  } finally {
    if (previousTemp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTemp;
  }
});

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listOnlineDeviceSerials } from "../list-online-device-serials";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
function fakeAdb(code: string): string {
  const directory = mkdtempSync(join(tmpdir(), "hub-online-serials-"));
  directories.push(directory);
  const path = join(directory, "adb");
  writeFileSync(path, `#!${process.execPath}\n${code}`, { mode: 0o755 });
  return path;
}

describe("listOnlineDeviceSerials", () => {
  test("uses only adb devices -l and excludes offline/unauthorized devices", async () => {
    const adbPath = fakeAdb(`
      if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(["devices", "-l"])) process.exit(1);
      console.log("List of devices attached\\nemulator-5554 device product:example\\nemulator-5556 offline\\nexample-phone unauthorized\\n192.168.1.20:5555 device");
    `);
    expect(await listOnlineDeviceSerials({ adbPath })).toEqual({
      value: ["emulator-5554", "192.168.1.20:5555"],
      error: null,
    });
  });
  test("discards partial output from a failed listing", async () => {
    const adbPath = fakeAdb('console.log("example-phone device"); process.exit(1);');
    const listed = await listOnlineDeviceSerials({ adbPath });
    expect(listed.value).toEqual([]);
    expect(listed.error).not.toBeNull();
  });
  test("bounds a stalled listing by default", async () => {
    const adbPath = fakeAdb("setInterval(() => {}, 1000);");
    const listed = await listOnlineDeviceSerials({ adbPath });
    expect(listed.value).toEqual([]);
    expect(listed.error).not.toBeNull();
  });
  test("supports a shorter listing deadline", async () => {
    const adbPath = fakeAdb("setInterval(() => {}, 1000);");
    const listed = await listOnlineDeviceSerials({ adbPath, timeoutMs: 50 });
    expect(listed.value).toEqual([]);
    expect(listed.error).not.toBeNull();
  });
  test("cancels the listing with its request", async () => {
    const adbPath = fakeAdb("setInterval(() => {}, 1000);");
    const listed = await listOnlineDeviceSerials({ adbPath, signal: AbortSignal.abort() });
    expect(listed.value).toEqual([]);
    expect(listed.error).not.toBeNull();
  });
});

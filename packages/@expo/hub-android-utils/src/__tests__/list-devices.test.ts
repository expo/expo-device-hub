import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { result } from "../errors";
import { listDevices } from "../list-devices";

// A fake SDK: one emulator over the network whose `emu avd name` fails, one
// phone whose getprop fails, and one phone that works.
const ADB_REPLIES: Record<string, string> = {
  "devices -l": "List of devices attached\n127.0.0.1:5555 device\nbroken device\nphone device\n",
  "-s 127.0.0.1:5555 shell getprop": "[ro.kernel.qemu]: [1]\n",
  "-s phone shell getprop": "[ro.product.model]: [Pixel]\n",
};

// POSIX runs the fake adb as a shell script.
const ADB_SH = `#!/bin/sh
case "$*" in
${Object.entries(ADB_REPLIES)
  .map(([args, reply]) => `  ${JSON.stringify(args)}) printf ${JSON.stringify(reply)} ;;`)
  .join("\n")}
  *) exit 1 ;;
esac
`;

// Windows needs a real adb.exe, so the fake adb is compiled with Bun.
const ADB_TS = `const replies: Record<string, string> = ${JSON.stringify(ADB_REPLIES)};
const reply = replies[process.argv.slice(2).join(" ")];
if (reply === undefined) process.exit(1);
process.stdout.write(reply);
`;

const isWindows = process.platform === "win32";

let sdk: string;
let savedHome: string | undefined;

function writeFakeAdb(platformTools: string): void {
  if (!isWindows) {
    writeFileSync(join(platformTools, "adb"), ADB_SH);
    chmodSync(join(platformTools, "adb"), 0o755);
    return;
  }
  const source = join(sdk, "fake-adb.ts");
  writeFileSync(source, ADB_TS);
  const build = Bun.spawnSync([
    process.execPath,
    "build",
    "--compile",
    source,
    "--outfile",
    join(platformTools, "adb.exe"),
  ]);
  if (build.exitCode !== 0) throw new Error(`Could not build fake adb.exe: ${build.stderr}`);
}

function writeFakeAvdmanager(bin: string): void {
  if (isWindows) {
    writeFileSync(join(bin, "avdmanager.bat"), "@echo off\r\nexit /b 0\r\n");
    return;
  }
  writeFileSync(join(bin, "avdmanager"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "avdmanager"), 0o755);
}

beforeAll(() => {
  sdk = mkdtempSync(join(tmpdir(), "fake-sdk-"));
  const platformTools = join(sdk, "platform-tools");
  const bin = join(sdk, "cmdline-tools", "latest", "bin");
  mkdirSync(platformTools);
  mkdirSync(bin, { recursive: true });
  writeFakeAdb(platformTools);
  writeFakeAvdmanager(bin);
  savedHome = process.env.ANDROID_HOME;
  process.env.ANDROID_HOME = sdk;
}, 60_000);

afterAll(() => {
  if (savedHome === undefined) delete process.env.ANDROID_HOME;
  else process.env.ANDROID_HOME = savedHome;
  rmSync(sdk, { recursive: true, force: true });
});

test("one failed device does not hide the others", async () => {
  const listed = await listDevices();
  expect(listed.value.map((device) => device.serial).sort()).toEqual(["127.0.0.1:5555", "phone"]);
  expect(listed.error).not.toBeNull();
});

const missingAvdmanager = { message: "avdmanager unavailable", error: new Error("ENOENT") };
const phone = "test-samsung";

describe("partial device discovery", () => {
  test("reports USB and both ADB wireless serial formats without guessing unknown transports", async () => {
    const listed = await listDevices({
      runAvdmanagerListAvd: async () => result(null),
      runAdbDevices: async () =>
        result(
          "List of devices attached\nusb-phone device usb:1-2\n192.0.2.1:5555 device\nadb-phone-key._adb-tls-connect._tcp device\nunknown device\n",
        ),
      runAdbGetprop: async () => result("[ro.product.model]: [Phone]"),
    });
    expect(listed.value.map((device) => device.transport)).toEqual([
      "usb",
      "wifi",
      "wifi",
      undefined,
    ]);
  });

  test("keeps a connected Samsung when Android command-line tools are missing", async () => {
    const listed = await listDevices({
      runAvdmanagerListAvd: async () => result(null, missingAvdmanager),
      runAdbDevices: async () =>
        result(`List of devices attached\n${phone} device model:SM_S731U1\n`),
      runAdbGetprop: async () =>
        result("[ro.product.model]: [SM-S731U1]\n[ro.build.version.release]: [17]"),
    });
    expect(listed.value).toMatchObject([{ type: "device", serial: phone, booted: true }]);
    expect(listed.error).toBe(missingAvdmanager);
  });

  test("one disconnected device does not hide another connected phone", async () => {
    const failure = { message: "getprop failed", error: new Error("device offline") };
    const listed = await listDevices({
      runAvdmanagerListAvd: async () => result(null),
      runAdbDevices: async () =>
        result(`List of devices attached\noffline-phone device\n${phone} device\n`),
      runAdbGetprop: async (_adb, serial) =>
        serial === phone ? result("[ro.product.model]: [SM-S731U1]") : result(null, failure),
    });
    expect(listed.value.map((device) => device.serial)).toEqual([phone]);
    expect(listed.error).toBe(failure);
  });
  test("keeps local Android devices without assigning them a wireless transport", async () => {
    const serials = ["127.0.0.1:5619", "127.2.3.4:5657", "localhost:5555", "[::1]:5555"];
    const listed = await listDevices({
      runAvdmanagerListAvd: async () => result(null, missingAvdmanager),
      runAdbDevices: async () => result(serials.map((serial) => `${serial} device`).join("\n")),
      runAdbGetprop: async () => result("[ro.product.model]: [Phone]"),
    });
    expect(listed.value.map((device) => device.serial)).toEqual(serials);
    for (const device of listed.value) {
      expect(device.type).toBe("device");
      expect(device.transport).toBeUndefined();
    }
    expect(listed.error).toBe(missingAvdmanager);
  });

  test("keeps an unnamed QEMU device by serial even when the AVD catalog is unavailable", async () => {
    const serial = "127.0.0.1:5555";
    const listed = await listDevices({
      runAvdmanagerListAvd: async () => result(null, missingAvdmanager),
      runAdbDevices: async () => result(`${serial} device`),
      runAdbGetprop: async () => result("[ro.boot.qemu]: [1]"),
      runAdbEmuAvdName: async () => result(null, { message: "no console", error: null }),
    });
    expect(listed.value).toMatchObject([{ type: "emulator", name: serial, serial, booted: true }]);
    expect(listed.error).toBe(missingAvdmanager);
  });

  test("keeps known AVDs when ADB is unavailable", async () => {
    const failure = { message: "adb unavailable", error: new Error("ENOENT") };
    const listed = await listDevices({
      runAvdmanagerListAvd: async () => result("Name: Medium_Phone"),
      runAdbDevices: async () => result(null, failure),
    });
    expect(listed.value).toMatchObject([{ type: "emulator", name: "Medium_Phone", booted: false }]);
    expect(listed.error).toBe(failure);
  });
});

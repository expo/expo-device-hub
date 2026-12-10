import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildEmulatorArgs,
  emulatorSerial,
  formatEmulatorCommand,
  spawnEmulator,
} from "../emulator";

// Keep the default `process.env` from picking up a developer's own extra args.
const shellExtraArgs = process.env.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS;
beforeEach(() => {
  delete process.env.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS;
});
afterEach(() => {
  if (shellExtraArgs === undefined) delete process.env.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS;
  else process.env.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS = shellExtraArgs;
});

describe("emulatorSerial", () => {
  test("formats the adb serial from the console port", () => {
    expect(emulatorSerial(5554)).toBe("emulator-5554");
  });
});

describe("buildEmulatorArgs", () => {
  test("builds the boot command for the avd and port", () => {
    expect(buildEmulatorArgs({ name: "expo-emu-host-0", port: 5554 })).toEqual([
      "-avd",
      "expo-emu-host-0",
      "-no-window",
      "-no-metrics",
      "-gpu",
      "auto",
      "-no-boot-anim",
      "-port",
      "5554",
    ]);
  });

  test("uses the given GPU mode in place of auto", () => {
    const args = buildEmulatorArgs({ name: "x", port: 5554, gpu: "host" }, {});
    expect(args.slice(args.indexOf("-gpu"), args.indexOf("-gpu") + 2)).toEqual(["-gpu", "host"]);
    expect(args).not.toContain("auto");
  });

  test("keeps a -gpu from EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS last, so it wins over host", () => {
    const args = buildEmulatorArgs(
      { name: "x", port: 5554, gpu: "host" },
      { EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS: "-gpu swiftshader_indirect" },
    );
    expect(args.lastIndexOf("-gpu")).toBe(args.length - 2);
    expect(args.at(-1)).toBe("swiftshader_indirect");
  });

  test("omits -no-audio, and never adds host audio, when audio is true or omitted", () => {
    for (const args of [
      buildEmulatorArgs({ name: "x", port: 5554 }, {}),
      buildEmulatorArgs({ name: "x", port: 5554, audio: true }, {}),
    ]) {
      expect(args).not.toContain("-no-audio");
      expect(args).not.toContain("-allow-host-audio");
      expect(args).toEqual([
        "-avd",
        "x",
        "-no-window",
        "-no-metrics",
        "-gpu",
        "auto",
        "-no-boot-anim",
        "-port",
        "5554",
      ]);
    }
  });

  test("adds -no-audio when audio is false", () => {
    expect(buildEmulatorArgs({ name: "x", port: 5554, audio: false }, {})).toContain("-no-audio");
  });

  test("stringifies the port for -port", () => {
    const args = buildEmulatorArgs({ name: "x", port: 5556 });
    expect(args[args.indexOf("-port") + 1]).toBe("5556");
  });

  test("appends extraArgs verbatim after the port", () => {
    const args = buildEmulatorArgs({
      name: "x",
      port: 5554,
      extraArgs: ["-camera-back", "imagefile:/tmp/a.png"],
    });
    expect(args.slice(-4)).toEqual(["-port", "5554", "-camera-back", "imagefile:/tmp/a.png"]);
  });

  test("adds nothing when extraArgs is empty or omitted", () => {
    const plain = buildEmulatorArgs({ name: "x", port: 5554 });
    expect(buildEmulatorArgs({ name: "x", port: 5554, extraArgs: [] })).toEqual(plain);
    expect(plain.at(-1)).toBe("5554");
  });

  test("appends EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS after extraArgs", () => {
    const args = buildEmulatorArgs(
      { name: "x", port: 5554, extraArgs: ["-camera-back", "imagefile:/tmp/a.png"] },
      { EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS: " -gpu  host\t" },
    );
    expect(args.slice(-4)).toEqual(["-camera-back", "imagefile:/tmp/a.png", "-gpu", "host"]);
  });

  test("preserves whitespace inside a quoted extra argument", () => {
    const args = buildEmulatorArgs(
      { name: "x", port: 5554 },
      {
        EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS: '-camera-back "imagefile:/tmp/my photo.png" -gpu host',
      },
    );
    expect(args.slice(-4)).toEqual(["-camera-back", "imagefile:/tmp/my photo.png", "-gpu", "host"]);
  });

  test("accepts single quotes and escaped whitespace in extra arguments", () => {
    const args = buildEmulatorArgs(
      { name: "x", port: 5554 },
      {
        EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS:
          "-camera-back 'imagefile:/tmp/my photo.png' -data /tmp/my\\ data.img",
      },
    );
    expect(args.slice(-4)).toEqual([
      "-camera-back",
      "imagefile:/tmp/my photo.png",
      "-data",
      "/tmp/my data.img",
    ]);
  });

  test("preserves backslashes in a quoted argument", () => {
    const args = buildEmulatorArgs(
      { name: "x", port: 5554 },
      { EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS: String.raw`-data "C:\tmp\data.img"` },
    );
    expect(args.slice(-2)).toEqual(["-data", String.raw`C:\tmp\data.img`]);
  });

  test("preserves literal variable references in extra arguments", () => {
    const args = buildEmulatorArgs(
      { name: "x", port: 5554 },
      { EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS: '-data "$HOME/my data.img"' },
    );
    expect(args.slice(-2)).toEqual(["-data", "$HOME/my data.img"]);
  });

  test("rejects shell operators in extra arguments", () => {
    expect(() =>
      buildEmulatorArgs(
        { name: "x", port: 5554 },
        { EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS: "-gpu host && echo unexpected" },
      ),
    ).toThrow("Invalid EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS: quote shell syntax");
  });

  test("adds nothing when EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS is unset or blank", () => {
    const plain = buildEmulatorArgs({ name: "x", port: 5554 }, {});
    const blank = buildEmulatorArgs(
      { name: "x", port: 5554 },
      { EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS: " " },
    );
    expect(blank).toEqual(plain);
    expect(plain.at(-1)).toBe("5554");
  });

  test("reads EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS from process.env by default", () => {
    process.env.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS = "-gpu host";
    expect(buildEmulatorArgs({ name: "x", port: 5554 }).slice(-2)).toEqual(["-gpu", "host"]);
    const command = formatEmulatorCommand("/sdk/emulator/emulator", { name: "x", port: 5554 });
    expect(command.endsWith("-port 5554 -gpu host")).toBe(true);
  });
});

describe("formatEmulatorCommand", () => {
  test("joins the binary and boot args into a runnable command", () => {
    const command = formatEmulatorCommand("/sdk/emulator/emulator", { name: "x", port: 5556 });
    expect(command.startsWith("/sdk/emulator/emulator ")).toBe(true);
    expect(command).toContain("-port 5556");
  });

  test("includes the extra args", () => {
    const command = formatEmulatorCommand("/sdk/emulator/emulator", {
      name: "x",
      port: 5554,
      extraArgs: ["-camera-back", "imagefile:/tmp/a.png"],
    });
    expect(command.endsWith("-port 5554 -camera-back imagefile\\:/tmp/a.png")).toBe(true);
  });

  test("puts the boot's variables first, so the command reproduces a preloaded agent", () => {
    const command = formatEmulatorCommand("/sdk/emulator/emulator", {
      name: "x",
      port: 5554,
      env: {
        DYLD_INSERT_LIBRARIES: "/my cache/agent.dylib",
        EXPO_EMULATOR_CAPTURE_SOCKET: "/tmp/a.sock",
      },
    });
    expect(
      command.startsWith(
        "DYLD_INSERT_LIBRARIES='/my cache/agent.dylib' EXPO_EMULATOR_CAPTURE_SOCKET=/tmp/a.sock /sdk/emulator/emulator ",
      ),
    ).toBe(true);
  });

  test("quotes parts containing whitespace", () => {
    const command = formatEmulatorCommand("/my sdk/emulator", { name: "x", port: 5554 });
    expect(command.startsWith("'/my sdk/emulator'")).toBe(true);
  });

  test("prints a quoted environment argument as one argument", () => {
    process.env.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS = '-data "/tmp/my data.img"';
    const command = formatEmulatorCommand("/sdk/emulator", { name: "x", port: 5554 });
    expect(command.endsWith("-data '/tmp/my data.img'")).toBe(true);
  });
});

describe("spawnEmulator", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hub-emulator-test-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("returns null when the binary does not exist", async () => {
    const spawned = await spawnEmulator(join(dir, "missing"), { name: "x", port: 5554 });
    expect(spawned.value).toBeNull();
    expect(spawned.error?.message).toBe("[android-utils] Failed to spawn `emulator`:");
  });

  test("adds env to the parent environment", async () => {
    const emulator = join(dir, "emulator");
    const output = join(dir, "env.txt");
    writeFileSync(emulator, `#!/bin/sh\nprintf '%s %s' "$HUB_TEST_EXTRA" "$HOME" > "${output}"\n`);
    chmodSync(emulator, 0o755);
    const spawned = await spawnEmulator(emulator, {
      name: "x",
      port: 5554,
      env: { HUB_TEST_EXTRA: "capture" },
    });
    await new Promise<void>((resolve) => spawned.value!.once("exit", () => resolve()));
    expect(readFileSync(output, "utf8")).toBe(`capture ${process.env.HOME}`);
  });
});

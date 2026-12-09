import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildEmulatorArgs,
  emulatorSerial,
  emulatorVersionSupportsEnvironment,
  ENVIRONMENT_CAMERA_ARGS,
  formatEmulatorCommand,
  formatEnvironmentIni,
  parseEmulatorVersion,
  prepareEmulatorCameraLaunch,
  readEmulatorVersion,
  resolveAvdDirectory,
  resolveAvdHome,
  spawnEmulator,
  writeEnvironmentIni,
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
      "-no-audio",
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

describe("environment camera launch preparation", () => {
  let dir: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "hub-emulator-cam-test-")));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("parses emulator versions and enforces >= 36.6.11 threshold", () => {
    expect(
      parseEmulatorVersion("INFO | Android emulator version 37.2.13.0 (build_id 16740729)\n"),
    ).toEqual([37, 2, 13]);
    expect(parseEmulatorVersion("Android emulator version 36.6.11")).toEqual([36, 6, 11]);
    expect(parseEmulatorVersion("no version")).toBeNull();

    expect(emulatorVersionSupportsEnvironment([36, 6, 11])).toBe(true);
    expect(emulatorVersionSupportsEnvironment([37, 0, 0])).toBe(true);
    expect(emulatorVersionSupportsEnvironment([36, 6, 10])).toBe(false);
    expect(emulatorVersionSupportsEnvironment([36, 1, 9])).toBe(false);
    expect(emulatorVersionSupportsEnvironment(null)).toBe(false);
  });

  test("readEmulatorVersion passes bounded timeout and maxBuffer to execSdkTool", async () => {
    const calls: unknown[][] = [];
    const version = await readEmulatorVersion("/sdk/emulator", async (tool, args, options) => {
      calls.push([tool, args, options]);
      return { stdout: "Android emulator version 37.1.0.0\n", stderr: "" };
    });
    expect(version).toEqual([37, 1, 0]);
    expect(calls).toEqual([
      ["/sdk/emulator", ["-version"], { timeout: 5_000, maxBuffer: 64 * 1024 }],
    ]);
  });

  test("resolves AVD home and directory with full Android SDK precedence and directory checks", async () => {
    expect(resolveAvdHome({ ANDROID_AVD_HOME: "/a/avd" }, "/home/u")).toBe("/a/avd");
    expect(resolveAvdHome({ ANDROID_EMULATOR_HOME: "/a/emu" }, "/home/u")).toBe(
      join("/a/emu", "avd"),
    );
    expect(resolveAvdHome({ ANDROID_USER_HOME: "/a/user" }, "/home/u")).toBe(
      join("/a/user", "avd"),
    );
    expect(resolveAvdHome({ ANDROID_SDK_HOME: "/a/sdk" }, "/home/u")).toBe(
      join("/a/sdk", ".android", "avd"),
    );
    expect(resolveAvdHome({}, "/home/u")).toBe(join("/home/u", ".android", "avd"));

    const avdDir = join(dir, "Pixel..9.avd");
    mkdirSync(avdDir, { recursive: true });
    writeFileSync(join(dir, "Pixel..9.ini"), `path=${avdDir}\n`, "utf8");
    expect(await resolveAvdDirectory("Pixel..9", { env: { ANDROID_AVD_HOME: dir } })).toBe(avdDir);
    expect(await resolveAvdDirectory("../bad", { env: { ANDROID_AVD_HOME: dir } })).toBeNull();
    expect(await resolveAvdDirectory("..", { env: { ANDROID_AVD_HOME: dir } })).toBeNull();
    expect(await resolveAvdDirectory(".", { env: { ANDROID_AVD_HOME: dir } })).toBeNull();

    // Missing `path` falls back to existing `path.rel`, and missing `path.rel` returns null.
    const userHome = join(dir, "android-user");
    const userAvdHome = join(userHome, "avd");
    const mediumAvdDir = join(userAvdHome, "Medium_Phone.avd");
    mkdirSync(mediumAvdDir, { recursive: true });
    writeFileSync(
      join(userAvdHome, "Medium_Phone.ini"),
      `path=${join(dir, "deleted-old-location")}\npath.rel=avd/Medium_Phone.avd\n`,
      "utf8",
    );
    writeFileSync(join(userAvdHome, "Missing.ini"), "path.rel=avd/Missing.avd\n", "utf8");
    expect(
      await resolveAvdDirectory("Medium_Phone", { env: { ANDROID_USER_HOME: userHome } }),
    ).toBe(mediumAvdDir);
    expect(
      await resolveAvdDirectory("Medium_Phone", { env: { ANDROID_AVD_HOME: userAvdHome } }),
    ).toBe(mediumAvdDir);
    expect(
      await resolveAvdDirectory("Missing", { env: { ANDROID_USER_HOME: userHome } }),
    ).toBeNull();
    const expectedFakeAvdDir = resolve("/fake/home", ".android", "avd", "Medium_Phone.avd");
    expect(
      await resolveAvdDirectory("Medium_Phone", {
        env: {},
        homeDir: "/fake/home",
        readText: async () => "path.rel=avd/Medium_Phone.avd\n",
        isDirectory: async (candidate) => candidate === expectedFakeAvdDir,
      }),
    ).toBe(expectedFakeAvdDir);
  });

  test("falls through missing custom AVD roots on ENOENT and ignores relative path= or absolute path.rel=", async () => {
    const fallbackHome = join(dir, "home");
    const defaultAvdRoot = join(fallbackHome, ".android", "avd");
    const defaultAvdDir = join(defaultAvdRoot, "FallbackPhone.avd");
    mkdirSync(defaultAvdDir, { recursive: true });
    writeFileSync(join(defaultAvdRoot, "FallbackPhone.ini"), `path=${defaultAvdDir}\n`, "utf8");

    expect(
      await resolveAvdDirectory("FallbackPhone", {
        env: { ANDROID_AVD_HOME: join(dir, "empty-avd-home") },
        homeDir: fallbackHome,
      }),
    ).toBe(defaultAvdDir);

    const emuHome = join(dir, "empty-emu-home");
    const userHome = join(dir, "user-home");
    const userAvdDir = join(userHome, "avd", "UserPhone.avd");
    mkdirSync(userAvdDir, { recursive: true });
    writeFileSync(join(userHome, "avd", "UserPhone.ini"), `path=${userAvdDir}\n`, "utf8");
    expect(
      await resolveAvdDirectory("UserPhone", {
        env: { ANDROID_EMULATOR_HOME: emuHome, ANDROID_USER_HOME: userHome },
        homeDir: fallbackHome,
      }),
    ).toBe(userAvdDir);

    // Relative path=. must not resolve against process.cwd(); fall through to path.rel instead.
    const relFallbackRoot = join(dir, "rel-check", "avd");
    const relFallbackDir = join(relFallbackRoot, "RelFallback.avd");
    mkdirSync(relFallbackDir, { recursive: true });
    writeFileSync(
      join(relFallbackRoot, "RelFallback.ini"),
      "path=.\npath.rel=avd/RelFallback.avd\n",
      "utf8",
    );
    expect(
      await resolveAvdDirectory("RelFallback", { env: { ANDROID_AVD_HOME: relFallbackRoot } }),
    ).toBe(relFallbackDir);

    // Absolute path.rel must be rejected.
    writeFileSync(
      join(relFallbackRoot, "AbsRel.ini"),
      `path=.\npath.rel=${relFallbackDir}\n`,
      "utf8",
    );
    expect(
      await resolveAvdDirectory("AbsRel", { env: { ANDROID_AVD_HOME: relFallbackRoot } }),
    ).toBeNull();
  });

  test("resolves path.rel against dirname(ANDROID_AVD_HOME) instead of an unrelated ANDROID_USER_HOME", async () => {
    const customAvdHome = join(dir, "custom", "avd");
    const customDemoDir = join(customAvdHome, "Demo.avd");
    const userHome = join(dir, "user", ".android");
    const userDemoDir = join(userHome, "avd", "Demo.avd");
    const userOnlyDir = join(userHome, "avd", "OnlyInUser.avd");
    mkdirSync(customDemoDir, { recursive: true });
    mkdirSync(userDemoDir, { recursive: true });
    mkdirSync(userOnlyDir, { recursive: true });

    const stalePath = join(dir, "stale-old-location", "Demo.avd");
    writeFileSync(
      join(customAvdHome, "Demo.ini"),
      `path=${stalePath}\npath.rel=avd/Demo.avd\n`,
      "utf8",
    );
    writeFileSync(
      join(customAvdHome, "OnlyInUser.ini"),
      `path=${join(dir, "stale-old-location", "OnlyInUser.avd")}\npath.rel=avd/OnlyInUser.avd\n`,
      "utf8",
    );

    const env = {
      ANDROID_AVD_HOME: customAvdHome,
      ANDROID_USER_HOME: userHome,
    };
    expect(await resolveAvdDirectory("Demo", { env })).toBe(customDemoDir);
    expect(await resolveAvdDirectory("OnlyInUser", { env })).toBeNull();

    const prep = await prepareEmulatorCameraLaunch({
      emulatorPath: "/sdk/emulator",
      avdName: "Demo",
      placeholderImagePath: "/tmp/placeholder.png",
      env,
      readVersion: async () => [37, 2, 13],
    });
    expect(prep).toEqual({ mode: "environment", args: [...ENVIRONMENT_CAMERA_ARGS] });
    expect(readFileSync(join(customDemoDir, "environment.ini"), "utf8")).toBe(
      "version = 1\nscene.mode = imagefile:/tmp/placeholder.png\n",
    );
    expect(readdirSync(userDemoDir)).toEqual([]);
  });

  test("resolves path.rel against the symlink target's parent on POSIX when ANDROID_AVD_HOME is a symlink", async () => {
    const storageAvdHome = join(dir, "storage", ".android", "avd");
    const targetAvdDir = join(storageAvdHome, "Demo.avd");
    const workDir = join(dir, "work");
    const symlinkAvdHome = join(workDir, "registry");
    mkdirSync(targetAvdDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    symlinkSync(storageAvdHome, symlinkAvdHome, process.platform === "win32" ? "junction" : "dir");

    writeFileSync(
      join(storageAvdHome, "Demo.ini"),
      `path=${join(dir, "nonexistent", "Demo.avd")}\npath.rel=avd/Demo.avd\n`,
      "utf8",
    );

    // Also verify the target's parent wins over an identically named sibling beside the link.
    const targetShadowedDir = join(storageAvdHome, "Shadowed.avd");
    const linkSiblingDir = join(workDir, "avd", "Shadowed.avd");
    mkdirSync(targetShadowedDir, { recursive: true });
    mkdirSync(linkSiblingDir, { recursive: true });
    writeFileSync(
      join(storageAvdHome, "Shadowed.ini"),
      `path=${join(dir, "nonexistent", "Shadowed.avd")}\npath.rel=avd/Shadowed.avd\n`,
      "utf8",
    );

    const env = { ANDROID_AVD_HOME: symlinkAvdHome };
    expect(await resolveAvdDirectory("Demo", { env, platform: "darwin" })).toBe(targetAvdDir);
    expect(await resolveAvdDirectory("Shadowed", { env, platform: "darwin" })).toBe(
      targetShadowedDir,
    );

    const prep = await prepareEmulatorCameraLaunch({
      emulatorPath: "/sdk/emulator",
      avdName: "Shadowed",
      placeholderImagePath: "/tmp/placeholder.png",
      env,
      platform: "darwin",
      readVersion: async () => [37, 2, 13],
    });
    expect(prep).toEqual({ mode: "environment", args: [...ENVIRONMENT_CAMERA_ARGS] });
    expect(readFileSync(join(targetShadowedDir, "environment.ini"), "utf8")).toBe(
      "version = 1\nscene.mode = imagefile:/tmp/placeholder.png\n",
    );
    expect(readdirSync(linkSiblingDir)).toEqual([]);
  });

  test("resolves path.rel against the lexical parent on Windows when ANDROID_AVD_HOME is a junction", async () => {
    const storageAvdHome = join(dir, "storage", ".android", "avd");
    const targetDemoDir = join(storageAvdHome, "Demo.avd");
    const targetOnlyDir = join(storageAvdHome, "TargetOnly.avd");
    const workDir = join(dir, "work");
    const lexicalDemoDir = join(workDir, "avd", "Demo.avd");
    const lexicalOnlyDir = join(workDir, "avd", "LexicalOnly.avd");
    const junctionAvdHome = join(workDir, "registry");
    mkdirSync(targetDemoDir, { recursive: true });
    mkdirSync(targetOnlyDir, { recursive: true });
    mkdirSync(lexicalDemoDir, { recursive: true });
    mkdirSync(lexicalOnlyDir, { recursive: true });
    symlinkSync(storageAvdHome, junctionAvdHome, process.platform === "win32" ? "junction" : "dir");

    writeFileSync(
      join(storageAvdHome, "Demo.ini"),
      `path=${join(dir, "nonexistent", "Demo.avd")}\npath.rel=avd/Demo.avd\n`,
      "utf8",
    );
    writeFileSync(
      join(storageAvdHome, "TargetOnly.ini"),
      `path=${join(dir, "nonexistent", "TargetOnly.avd")}\npath.rel=avd/TargetOnly.avd\n`,
      "utf8",
    );
    writeFileSync(
      join(storageAvdHome, "LexicalOnly.ini"),
      `path=${join(dir, "nonexistent", "LexicalOnly.avd")}\npath.rel=avd/LexicalOnly.avd\n`,
      "utf8",
    );

    const env = { ANDROID_AVD_HOME: junctionAvdHome };
    // Windows collapses `..` lexically before traversing the junction.
    expect(await resolveAvdDirectory("Demo", { env, platform: "win32" })).toBe(lexicalDemoDir);
    expect(await resolveAvdDirectory("LexicalOnly", { env, platform: "win32" })).toBe(
      lexicalOnlyDir,
    );
    expect(await resolveAvdDirectory("TargetOnly", { env, platform: "win32" })).toBeNull();

    // POSIX follows the symlink before traversing `..`.
    expect(await resolveAvdDirectory("Demo", { env, platform: "darwin" })).toBe(targetDemoDir);
    expect(await resolveAvdDirectory("TargetOnly", { env, platform: "darwin" })).toBe(
      targetOnlyDir,
    );
    expect(await resolveAvdDirectory("LexicalOnly", { env, platform: "darwin" })).toBeNull();

    const prep = await prepareEmulatorCameraLaunch({
      emulatorPath: "/sdk/emulator",
      avdName: "Demo",
      placeholderImagePath: "/tmp/placeholder.png",
      env,
      platform: "win32",
      readVersion: async () => [37, 2, 13],
    });
    expect(prep).toEqual({ mode: "environment", args: [...ENVIRONMENT_CAMERA_ARGS] });
    expect(readFileSync(join(lexicalDemoDir, "environment.ini"), "utf8")).toBe(
      "version = 1\nscene.mode = imagefile:/tmp/placeholder.png\n",
    );
    expect(readdirSync(targetDemoDir)).toEqual([]);
  });

  test("formats and atomically writes environment.ini while refusing control characters and padded values", async () => {
    expect(formatEnvironmentIni()).toBe("version = 1\n");
    expect(formatEnvironmentIni("imagefile:/tmp/p.png")).toBe(
      "version = 1\nscene.mode = imagefile:/tmp/p.png\n",
    );
    expect(() => formatEnvironmentIni("")).toThrow("empty or padded");
    expect(() => formatEnvironmentIni(" imagefile:/tmp/p.png")).toThrow("empty or padded");
    expect(() => formatEnvironmentIni("imagefile:/tmp/p.png ")).toThrow("empty or padded");
    expect(() => formatEnvironmentIni("imagefile:/tmp/p\nscene.mode = color:#000000")).toThrow(
      "control characters",
    );

    await writeEnvironmentIni(dir, "imagefile:/tmp/placeholder.png");
    expect(readFileSync(join(dir, "environment.ini"), "utf8")).toBe(
      "version = 1\nscene.mode = imagefile:/tmp/placeholder.png\n",
    );
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  test("selects environment mode for >= 36.6.11 and falls back to imagefile for old or unreadable versions", async () => {
    const avdDir = join(dir, "Pixel_9.avd");
    mkdirSync(avdDir, { recursive: true });
    writeFileSync(join(dir, "Pixel_9.ini"), `path=${avdDir}\n`, "utf8");
    const fallback = [
      "-camera-back",
      "imagefile:/tmp/back.png",
      "-camera-front",
      "imagefile:/tmp/front.png",
    ];

    const modern = await prepareEmulatorCameraLaunch({
      emulatorPath: "/sdk/emulator",
      avdName: "Pixel_9",
      placeholderImagePath: "/tmp/placeholder.png",
      fallbackArgs: fallback,
      env: { ANDROID_AVD_HOME: dir },
      readVersion: async () => [36, 6, 11],
    });
    expect(modern).toEqual({ mode: "environment", args: [...ENVIRONMENT_CAMERA_ARGS] });
    expect(readFileSync(join(avdDir, "environment.ini"), "utf8")).toBe(
      "version = 1\nscene.mode = imagefile:/tmp/placeholder.png\n",
    );

    const old = await prepareEmulatorCameraLaunch({
      emulatorPath: "/sdk/emulator",
      avdName: "Pixel_9",
      placeholderImagePath: "/tmp/placeholder.png",
      fallbackArgs: fallback,
      env: { ANDROID_AVD_HOME: dir },
      readVersion: async () => [36, 1, 9],
    });
    expect(old).toEqual({ mode: "imagefile", args: fallback });

    const unreadable = await prepareEmulatorCameraLaunch({
      emulatorPath: "/sdk/emulator",
      avdName: "Pixel_9",
      placeholderImagePath: "/tmp/placeholder.png",
      fallbackArgs: fallback,
      env: { ANDROID_AVD_HOME: dir },
      readVersion: async () => null,
    });
    expect(unreadable).toEqual({ mode: "imagefile", args: fallback });

    await expect(
      prepareEmulatorCameraLaunch({
        emulatorPath: "/sdk/emulator",
        avdName: "Pixel_9",
        placeholderImagePath: "   ",
        fallbackArgs: fallback,
        env: { ANDROID_AVD_HOME: dir },
        readVersion: async () => [36, 6, 11],
      }),
    ).rejects.toThrow("placeholderImagePath is required");

    await expect(
      prepareEmulatorCameraLaunch({
        emulatorPath: "/sdk/emulator",
        avdName: "Pixel_9",
        placeholderImagePath: " /tmp/placeholder.png",
        fallbackArgs: fallback,
        env: { ANDROID_AVD_HOME: dir },
        readVersion: async () => [36, 6, 11],
      }),
    ).rejects.toThrow("leading or trailing whitespace");

    await expect(
      prepareEmulatorCameraLaunch({
        emulatorPath: "/sdk/emulator",
        avdName: "Pixel_9",
        placeholderImagePath: "relative/placeholder.png",
        fallbackArgs: fallback,
        env: { ANDROID_AVD_HOME: dir },
        readVersion: async () => [36, 6, 11],
      }),
    ).rejects.toThrow("absolute path");

    // Filesystem I/O failure in writeIni falls back to imagefile mode instead of aborting boot.
    const ioFallback = await prepareEmulatorCameraLaunch({
      emulatorPath: "/sdk/emulator",
      avdName: "Pixel_9",
      placeholderImagePath: "/tmp/placeholder.png",
      fallbackArgs: fallback,
      env: { ANDROID_AVD_HOME: dir },
      readVersion: async () => [37, 2, 13],
      writeIni: async () => {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      },
    });
    expect(ioFallback).toEqual({ mode: "imagefile", args: fallback });
  });
});

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "shell-quote";
import { bootDevice } from "../boot-device";

const directories: string[] = [];
const savedEnv = {
  ANDROID_HOME: process.env.ANDROID_HOME,
  ANDROID_AVD_HOME: process.env.ANDROID_AVD_HOME,
  EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS: process.env.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS,
};
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test
  .skipIf(process.platform === "win32")
  .each([
    "hw.gpu.mode=swiftshader\nhw.gpu.enabled=yes",
    "hw.gpu.mode=auto\nhw.gpu.enabled=yes",
    "hw.gpu.enabled=no",
  ])("boot preserves the saved AVD settings: %s", async (config) => {
  const dir = mkdtempSync(join(tmpdir(), "avd-gpu-"));
  directories.push(dir);
  const sdk = join(dir, "sdk");
  const avds = join(dir, "avds");
  const avd = join(dir, "relocated phone.avd");
  const output = join(dir, "args.json");
  for (const path of [join(sdk, "emulator"), avds, avd]) mkdirSync(path, { recursive: true });
  writeFileSync(join(avds, "MyPhone.ini"), `path=${avd}\n`);
  writeFileSync(join(avd, "config.ini"), config);
  writeFileSync(
    join(sdk, "emulator", "emulator"),
    `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(output)}, JSON.stringify(process.argv.slice(2)));`,
    { mode: 0o755 },
  );
  process.env.ANDROID_HOME = sdk;
  process.env.ANDROID_AVD_HOME = avds;
  process.env.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS = "";
  const booted = await bootDevice({
    name: "MyPhone",
    port: 5554,
    env: { ANDROID_HOME: sdk, ANDROID_AVD_HOME: avds, EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS: "" },
  });
  expect(booted.error).toBeNull();
  expect(booted.value).not.toBeNull();
  expect((await booted.value!.exited).code).toBe(0);
  expect(JSON.parse(readFileSync(output, "utf8"))).not.toContain("-gpu");
  expect(parse(booted.value!.command)).not.toContain("-gpu");
});

test.skipIf(process.platform === "win32")(
  "bootDevice wires environment camera mode for emulator >= 36.6.11 and falls back on older versions or unwritable environment.ini",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "avd-cam-boot-"));
    directories.push(dir);
    const sdk = join(dir, "sdk");
    const avds = join(dir, "avds");
    const avd = join(dir, "MyPhone.avd");
    const output = join(dir, "args.json");
    const placeholder = join(dir, "placeholder.png");
    for (const path of [join(sdk, "emulator"), avds, avd]) mkdirSync(path, { recursive: true });
    writeFileSync(join(avds, "MyPhone.ini"), `path=${avd}\n`);
    writeFileSync(join(avd, "config.ini"), "hw.gpu.mode=auto\n");
    writeFileSync(placeholder, "png");

    const writeFakeEmulator = (versionLine: string) => {
      writeFileSync(
        join(sdk, "emulator", "emulator"),
        `#!${process.execPath}
const fs = require("node:fs");
if (process.argv.includes("-version")) {
  process.stdout.write(${JSON.stringify(versionLine)});
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(output)}, JSON.stringify(process.argv.slice(2)));
`,
        { mode: 0o755 },
      );
    };

    const fallbackArgs = ["-camera-back", `imagefile:${placeholder}`];

    // Modern emulator -> environment mode + environment.ini written.
    writeFakeEmulator("INFO | Android emulator version 37.2.13.0 (build_id 16740729)\n");
    const modern = await bootDevice({
      name: "MyPhone",
      port: 5554,
      env: { ANDROID_HOME: sdk, ANDROID_AVD_HOME: avds, EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS: "" },
      camera: { placeholderImagePath: placeholder, fallbackArgs },
      extraArgs: ["-no-snapshot"],
    });
    expect(modern.error).toBeNull();
    expect((await modern.value!.exited).code).toBe(0);
    const modernArgs = JSON.parse(readFileSync(output, "utf8")) as string[];
    expect(modernArgs.slice(-5)).toEqual([
      "-camera-back",
      "environment",
      "-camera-front",
      "environment",
      "-no-snapshot",
    ]);
    expect(readFileSync(join(avd, "environment.ini"), "utf8")).toBe(
      `version = 1\nscene.mode = imagefile:${placeholder}\n`,
    );

    // Unwritable environment.ini (directory collision -> EISDIR) falls back to imagefile instead of failing boot.
    rmSync(join(avd, "environment.ini"));
    mkdirSync(join(avd, "environment.ini"));
    const ioFallback = await bootDevice({
      name: "MyPhone",
      port: 5556,
      env: { ANDROID_HOME: sdk, ANDROID_AVD_HOME: avds, EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS: "" },
      camera: { placeholderImagePath: placeholder, fallbackArgs },
    });
    expect(ioFallback.error).toBeNull();
    expect((await ioFallback.value!.exited).code).toBe(0);
    expect(JSON.parse(readFileSync(output, "utf8"))).toEqual(
      expect.arrayContaining(["-camera-back", `imagefile:${placeholder}`]),
    );
    rmSync(join(avd, "environment.ini"), { recursive: true, force: true });

    // Older emulator -> imagefile fallback.
    writeFakeEmulator("Android emulator version 36.1.9.0\n");
    const old = await bootDevice({
      name: "MyPhone",
      port: 5558,
      env: { ANDROID_HOME: sdk, ANDROID_AVD_HOME: avds, EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS: "" },
      camera: { placeholderImagePath: placeholder, fallbackArgs },
    });
    expect(old.error).toBeNull();
    expect((await old.value!.exited).code).toBe(0);
    const oldArgs = JSON.parse(readFileSync(output, "utf8")) as string[];
    expect(oldArgs).toContain(`imagefile:${placeholder}`);
    expect(oldArgs).not.toContain("environment");
  },
);

import { afterEach, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultAvdGpu } from "../avd-gpu";
import { buildEmulatorArgs } from "../emulator";

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(config: string | null, rootName = ".android/avd") {
  const home = mkdtempSync(join(tmpdir(), "avd-settings-"));
  directories.push(home);
  const registry = join(home, rootName);
  const path = join(home, "moved AVD.avd");
  mkdirSync(registry, { recursive: true });
  mkdirSync(path);
  writeFileSync(join(registry, "MyPhone.ini"), `path=${path}\npath.rel=avd/MyPhone.avd\n`);
  if (config !== null) writeFileSync(join(path, "config.ini"), config);
  return { home, registry, path };
}

test.each([
  "hw.gpu.mode=swiftshader",
  "hw.gpu.mode=lavapipe",
  "hw.gpu.mode=host",
  "hw.gpu.mode=auto",
  "hw.gpu.enabled=no",
  "hw.gpu.enabled=yes",
  "hw.gpu.mode=",
])("preserves a saved setting without detecting the host: %s", async (config) => {
  const { home } = fixture(config);
  const defaultGpu = mock(async () => "host" as const);
  const gpu = await defaultAvdGpu("MyPhone", { env: {}, home, defaultGpu });
  expect(gpu).toBeNull();
  expect(defaultGpu).not.toHaveBeenCalled();
  expect(buildEmulatorArgs({ name: "MyPhone", port: 5554, gpu }, {})).not.toContain("-gpu");
});

test.each(["host", "auto"] as const)(
  "uses host detection only without saved settings: %s",
  async (mode) => {
    const { home } = fixture("hw.ramSize=2048\n# hw.gpu.mode=swiftshader");
    const defaultGpu = mock(async () => mode);
    expect(await defaultAvdGpu("MyPhone", { env: {}, home, defaultGpu })).toBe(mode);
    expect(defaultGpu).toHaveBeenCalledTimes(1);
  },
);

test.each(["ANDROID_AVD_HOME", "ANDROID_EMULATOR_HOME", "ANDROID_USER_HOME", "ANDROID_SDK_HOME"])(
  "honors %s and a relocated absolute AVD path",
  async (key) => {
    const rootName =
      key === "ANDROID_AVD_HOME"
        ? "custom"
        : key === "ANDROID_SDK_HOME"
          ? "custom/.android/avd"
          : "custom/avd";
    const { home, registry } = fixture("hw.gpu.mode=swiftshader", rootName);
    // Choosing the wrong registry would force host instead of preserving software.
    mkdirSync(join(home, ".android/avd"), { recursive: true });
    const defaultPath = join(home, "default.avd");
    mkdirSync(defaultPath);
    writeFileSync(join(defaultPath, "config.ini"), "hw.ramSize=2048\n");
    writeFileSync(join(home, ".android/avd/MyPhone.ini"), `path=${defaultPath}\n`);
    const value = key === "ANDROID_AVD_HOME" ? registry : join(home, "custom");
    expect(
      await defaultAvdGpu("MyPhone", {
        env: { [key]: value },
        home,
        defaultGpu: async () => "host",
      }),
    ).toBeNull();
  },
);

test("falls through missing custom registry entries to the default directory", async () => {
  const { home } = fixture("hw.ramSize=2048");
  expect(
    await defaultAvdGpu("MyPhone", {
      env: { ANDROID_AVD_HOME: join(home, "empty") },
      home,
      defaultGpu: async () => "host",
    }),
  ).toBe("host");
});

test.each([null, "relative", "malformed", "missing-registry"])(
  "delegates uncertain configuration to the emulator: %s",
  async (kind) => {
    const { home, registry } = fixture(null);
    if (kind === "relative")
      writeFileSync(join(registry, "MyPhone.ini"), "path.rel=avd/MyPhone.avd\n");
    if (kind === "malformed") writeFileSync(join(registry, "MyPhone.ini"), "path=relative.avd\n");
    if (kind === "missing-registry") rmSync(join(registry, "MyPhone.ini"));
    const defaultGpu = mock(async () => "host" as const);
    expect(await defaultAvdGpu("MyPhone", { env: {}, home, defaultGpu })).toBeNull();
    expect(defaultGpu).not.toHaveBeenCalled();
  },
);

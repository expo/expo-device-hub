import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAndroidRenderer, readAndroidRenderer } from "../android-renderer";

// "Graphics Adapter" lines that emulator 37.2.7 printed on a Mac mini M2, and
// that emulator 37.1.11 printed on an EAS Linux VM.
const MAC_AUTO =
  "Android Emulator OpenGL ES Translator (ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (LLVM 10.0.0) (0x0000C0DE)), SwiftShader driver-5.0.0))";
const MAC_HOST = "Android Emulator OpenGL ES Translator (Apple M2)";
const LINUX_LAVAPIPE =
  "Android Emulator OpenGL ES Translator (ANGLE (Mesa, Vulkan 1.4.318 (llvmpipe (LLVM 21.0.0 256 bits) (0x00000000)), llvmpipe-25.2.4))";
const LINUX_AUTO = "Android Emulator OpenGL ES Translator (Google SwiftShader)";

const dump = (renderer: string) =>
  `Other diagnostics\r\nGLES: Google (Google Inc. (Google)), ${renderer}, OpenGL ES 3.1 (ANGLE 2.1.1)\r\nMore diagnostics`;

// SurfaceFlinger and vkjson fields observed on API 35 / emulator 37.2.7 on M2.
const VULKAN_DUMP = " ------------RE Vulkan----------\n Vulkan device initialized: 1\n";
const vkjson = (name = "Apple M2", type = 1, driver = "MoltenVK") =>
  JSON.stringify({
    devices: [
      {
        properties: { deviceName: name, deviceType: type },
        core12: { properties: { driverName: driver } },
      },
    ],
  });

describe("parseAndroidRenderer", () => {
  test.each([
    [MAC_AUTO, "SwiftShader", true],
    [LINUX_LAVAPIPE, "llvmpipe", true],
    [LINUX_AUTO, "SwiftShader", true],
    ["lavapipe", "lavapipe", true],
    [MAC_HOST, "Apple M2", false],
    ["ANGLE (Apple, ANGLE Metal Renderer: Apple M2 Pro, Unspecified Version)", null, false],
    // A phone's GPU, in the format of its GLES line (not captured from a device here).
    ["Adreno (TM) 740", null, false],
  ])("reads %s", (renderer, name, software) => {
    expect(parseAndroidRenderer(dump(renderer))).toEqual({
      renderer,
      name: name ?? renderer,
      software,
    });
  });

  test.each([
    "",
    "Permission denied",
    "Vulkan device initialized: 1",
    "GLES:",
    "GLES: vendor, , 3.1",
  ])("returns null without a renderer: %j", (output) => {
    expect(parseAndroidRenderer(output)).toBeNull();
  });

  test.each([
    ["Apple M2", 1, "MoltenVK", "Apple M2", false],
    ["Example discrete GPU", 2, "Example driver", "Example discrete GPU", false],
    ["llvmpipe (LLVM 21.1.4, 128 bits)", 4, "llvmpipe", "llvmpipe", true],
    ["Example CPU device", 4, "Example driver", "Example CPU device", true],
    ["SwiftShader Device", 3, "SwiftShader", "SwiftShader", true],
    ["Virtual device", 3, "lavapipe", "lavapipe", true],
  ])("reads an active Vulkan device %s", (renderer, type, driver, name, software) => {
    expect(parseAndroidRenderer(VULKAN_DUMP, vkjson(renderer, type, driver))).toEqual({
      renderer,
      name,
      software,
    });
  });

  test.each([
    undefined,
    "not JSON",
    "null",
    "{}",
    '{"devices":[]}',
    '{"devices":[null]}',
    '{"devices":[{"properties":{"deviceType":1}}]}',
    vkjson("Unknown device", 0, "Unknown driver"),
    vkjson("Virtual device", 3, "Unknown driver"),
    JSON.stringify({ devices: [{ properties: { deviceName: "Unknown type" } }] }),
    JSON.stringify({ devices: [...JSON.parse(vkjson()).devices, null] }),
    JSON.stringify({ devices: [...JSON.parse(vkjson()).devices, ...JSON.parse(vkjson()).devices] }),
  ])("does not guess Vulkan rendering from ambiguous properties: %j", (json) => {
    expect(parseAndroidRenderer(VULKAN_DUMP, json)).toBeNull();
  });

  test("requires an initialized Vulkan RenderEngine, not capability or feature flags", () => {
    for (const output of [
      "Vulkan device initialized: 1",
      "vulkan_renderengine: true",
      VULKAN_DUMP.replace("initialized: 1", "initialized: 0"),
      VULKAN_DUMP.replace("RE Vulkan", "RE Vulkan (Ganesh)").replace(
        "initialized: 1",
        "initialized: 0",
      ),
      VULKAN_DUMP.replace("RE Vulkan", "RE Vulkan (Graphite)").replace(
        "initialized: 1",
        "initialized: 0",
      ),
      " ------------RE Vulkan----------\n Vulkan protected device initialized: 1\n",
    ]) {
      expect(parseAndroidRenderer(output, vkjson())).toBeNull();
    }
  });

  test("active Vulkan wins over an unrelated GLES line", () => {
    expect(parseAndroidRenderer(VULKAN_DUMP + dump(MAC_HOST))).toBeNull();
    expect(
      parseAndroidRenderer(VULKAN_DUMP + dump(MAC_HOST), vkjson("llvmpipe", 4, "llvmpipe")),
    ).toEqual({ renderer: "llvmpipe", name: "llvmpipe", software: true });
  });
});

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function fakeAdb(code: string, interpreter = process.execPath): string {
  const directory = mkdtempSync(join(tmpdir(), "hub-renderer-test-"));
  directories.push(directory);
  const path = join(directory, "adb");
  writeFileSync(path, `#!${interpreter}\n${code}`, { mode: 0o755 });
  return path;
}

describe("readAndroidRenderer", () => {
  test("reads the selected serial", async () => {
    const adbPath = fakeAdb(`
      const expected = ["-s", "emulator-5556", "shell", "dumpsys", "SurfaceFlinger"];
      if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(expected)) process.exit(1);
      console.log(${JSON.stringify(dump(MAC_AUTO))});
    `);
    expect(await readAndroidRenderer("emulator-5556", { adbPath })).toEqual({
      value: { renderer: MAC_AUTO, name: "SwiftShader", software: true },
      error: null,
    });
  });

  test("returns null on a failed command, even with a renderer in stdout", async () => {
    const adbPath = fakeAdb(`console.log(${JSON.stringify(dump(MAC_AUTO))}); process.exit(1);`);
    const read = await readAndroidRenderer("emulator-5554", { adbPath });
    expect(read.value).toBeNull();
    expect(read.error).not.toBeNull();
  });

  test("returns null on a timeout", async () => {
    const adbPath = fakeAdb("setInterval(() => {}, 1000);");
    const read = await readAndroidRenderer("emulator-5554", { adbPath, timeoutMs: 50 });
    expect(read.value).toBeNull();
    expect(read.error).not.toBeNull();
  });

  test("returns null when cancelled", async () => {
    const adbPath = fakeAdb("setInterval(() => {}, 1000);");
    const read = await readAndroidRenderer("emulator-5554", {
      adbPath,
      signal: AbortSignal.abort(),
    });
    expect(read.value).toBeNull();
    expect(read.error).not.toBeNull();
  });

  test.each(["RE Vulkan", "RE Vulkan (Ganesh)", "RE Vulkan (Graphite)"])(
    "reads Vulkan properties for the selected device's initialized %s compositor",
    async (header) => {
      const surfaceFlinger = VULKAN_DUMP.replace("RE Vulkan", header);
      const adbPath = fakeAdb(`
      if (process.argv[2] !== "-s" || process.argv[3] !== "emulator-5556") process.exit(1);
      const command = process.argv.slice(4).join(" ");
      if (command === "shell dumpsys SurfaceFlinger") console.log(${JSON.stringify(surfaceFlinger)});
      else if (command === "shell cmd gpu vkjson") console.log(${JSON.stringify(vkjson())});
      else process.exit(1);
    `);
      expect(await readAndroidRenderer("emulator-5556", { adbPath })).toEqual({
        value: { renderer: "Apple M2", name: "Apple M2", software: false },
        error: null,
      });
    },
  );

  test("does not substitute GLES when the active Vulkan properties command fails", async () => {
    const adbPath = fakeAdb(`
      if (process.argv.includes("dumpsys")) console.log(${JSON.stringify(VULKAN_DUMP + dump(MAC_HOST))});
      else process.exit(1);
    `);
    const read = await readAndroidRenderer("emulator-5554", { adbPath });
    expect(read.value).toBeNull();
    expect(read.error).not.toBeNull();
  });

  test("shares the timeout budget between SurfaceFlinger and Vulkan properties", async () => {
    // Shell avoids counting a second JS runtime's startup in this deadline test.
    const adbPath = fakeAdb(
      `
      sleep 0.15
      if [ "$4" = "dumpsys" ]; then
        printf '%s\\n' '${VULKAN_DUMP}'
      else
        printf '%s\\n' '${vkjson()}'
      fi
    `,
      "/bin/sh",
    );
    const read = await readAndroidRenderer("emulator-5554", { adbPath, timeoutMs: 250 });
    expect(read.value).toBeNull();
    expect(read.error).not.toBeNull();
  });
});

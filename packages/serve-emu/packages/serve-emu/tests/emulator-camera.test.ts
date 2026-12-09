import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { ChildProcess, spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  emulatorVersionSupportsEnvironment,
  parseEmulatorVersion,
  resolveAvdDirectory,
  resolveAvdHome,
  startEmulator,
} from "../src/emulator.ts";
import {
  cameraFeedPath,
  cameraFeedRoot,
  cameraLaunchArgs,
  cameraPlaceholderPath,
  createCameraEngineRegistry,
  ENVIRONMENT_CAMERA_LAUNCH_ARGS,
  prepareEnvironmentCameraLaunch,
  readCameraImage,
  readCameraStatus,
  seedCameraFeeds,
} from "../src/camera.ts";
import type { execText } from "../src/exec.ts";

const unwired = async () => false;

function result(stdout = "") {
  return { status: 0, signal: null, stdout, stderr: "", timedOut: false, error: null };
}

function bootingExec(): typeof execText {
  return (async (command, args) => {
    if (command === "/sdk/emulator") return result("Pixel_8\n");
    const adbCommand = (args as string[]).slice(2).join(" ");
    if (adbCommand === "get-state") return result("device\n");
    if (adbCommand === "shell getprop sys.boot_completed") return result("1\n");
    if (adbCommand === "emu kill") return result("");
    if (adbCommand === "emu avd name") return result("Other_Avd\n");
    if (adbCommand === "shell getprop ro.boot.qemu.avd_name") return result("Other_Avd\n");
    throw new Error(`unexpected adb command: ${adbCommand}`);
  }) as typeof execText;
}

function fakeSpawn(calls: unknown[][]) {
  const proc = Object.assign(new EventEmitter(), {
    exitCode: null,
    signalCode: null,
    kill: () => true,
  }) as unknown as ChildProcess;
  return ((command: string, args: string[], options: unknown) => {
    calls.push([command, args, options]);
    return proc;
  }) as unknown as typeof spawn;
}

let root: string;
const previousRoot = process.env.SERVE_EMU_CAMERA_DIR;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "serve-emu-emulator-camera-"));
  process.env.SERVE_EMU_CAMERA_DIR = root;
});

afterEach(async () => {
  if (previousRoot === undefined) delete process.env.SERVE_EMU_CAMERA_DIR;
  else process.env.SERVE_EMU_CAMERA_DIR = previousRoot;
  await rm(root, { recursive: true, force: true });
});

describe("startEmulator camera wiring", () => {
  test("attaches both imagefile feeds and seeds them before spawning", async () => {
    const spawnCalls: unknown[][] = [];
    const launch = await startEmulator(
      {
        avd: "Pixel_8",
        emulatorPath: "/sdk/emulator",
        port: 5560,
        gpu: "host",
        camera: true,
      },
      {
        execText: bootingExec(),
        listAllDevices: async () => [],
        spawn: fakeSpawn(spawnCalls),
      },
    );

    expect(launch.cameraFeed).toBe(true);
    expect(spawnCalls[0]?.[1]).toEqual([
      "@Pixel_8",
      "-port",
      "5560",
      "-no-metrics",
      "-gpu",
      "host",
      ...cameraLaunchArgs("emulator-5560"),
    ]);

    const status = await readCameraStatus("emulator-5560", unwired);
    expect(status.feeds.every((feed) => feed.placeholder)).toBe(true);
  });

  test("leaves the camera flags off by default", async () => {
    const spawnCalls: unknown[][] = [];
    const launch = await startEmulator(
      { avd: "Pixel_8", emulatorPath: "/sdk/emulator", port: 5560 },
      {
        execText: bootingExec(),
        listAllDevices: async () => [],
        spawn: fakeSpawn(spawnCalls),
      },
    );

    expect(launch.cameraFeed).toBe(false);
    expect(spawnCalls[0]?.[1]).toEqual(["@Pixel_8", "-port", "5560", "-no-metrics"]);
    const status = await readCameraStatus("emulator-5560", unwired);
    expect(status.feeds.every((feed) => feed.present)).toBe(false);
  });

  test("reports no feed when it reuses an already running AVD", async () => {
    const runExec = (async (command, args) => {
      if (command === "/sdk/emulator") return result("Pixel_8\n");
      const adbCommand = (args as string[]).slice(2).join(" ");
      if (adbCommand === "emu avd name") return result("Pixel_8\n");
      throw new Error(`unexpected adb command: ${adbCommand}`);
    }) as typeof execText;

    const launch = await startEmulator(
      { avd: "Pixel_8", emulatorPath: "/sdk/emulator", camera: true },
      {
        execText: runExec,
        listAllDevices: async () => [{ serial: "emulator-5554", state: "device" }],
        spawn: fakeSpawn([]),
      },
    );

    expect(launch).toMatchObject({
      serial: "emulator-5554",
      ownsProcess: false,
      cameraFeed: false,
    });
  });

  test("launches in environment mode and writes environment.ini atomically for emulator >= 36.6.11", async () => {
    const avdHome = await mkdtemp(join(tmpdir(), "serve-emu-avd-home-"));
    const avdDir = join(avdHome, "Pixel_8.avd");
    await mkdir(avdDir, { recursive: true });
    await writeFile(join(avdHome, "Pixel_8.ini"), `path=${avdDir}\n`, "utf8");

    try {
      const runExec = (async (command, args) => {
        if (command === "/sdk/emulator") {
          if ((args as string[]).includes("-version")) {
            return result(
              "INFO | Android emulator version 37.2.13.0 (build_id 16740729) (CL:N/A)\n",
            );
          }
          return result("Pixel_8\n");
        }
        const adbCommand = (args as string[]).slice(2).join(" ");
        if (adbCommand === "get-state") return result("device\n");
        if (adbCommand === "shell getprop sys.boot_completed") return result("1\n");
        if (adbCommand === "emu kill") return result("");
        throw new Error(`unexpected adb command: ${adbCommand}`);
      }) as typeof execText;

      const spawnCalls: unknown[][] = [];
      const disposedSerials: string[] = [];
      const launch = await startEmulator(
        {
          avd: "Pixel_8",
          emulatorPath: "/sdk/emulator",
          port: 5562,
          gpu: "host",
          camera: true,
        },
        {
          execText: runExec,
          listAllDevices: async () => [],
          spawn: fakeSpawn(spawnCalls),
          env: { ANDROID_AVD_HOME: avdHome } as NodeJS.ProcessEnv,
          disposeCamera: async (serial) => {
            disposedSerials.push(serial);
          },
        },
      );

      expect(disposedSerials).toEqual(["emulator-5562"]);
      expect(launch.cameraFeed).toBe(true);
      expect(launch.cameraMode).toBe("environment");
      expect(spawnCalls[0]?.[1]).toEqual([
        "@Pixel_8",
        "-port",
        "5562",
        "-no-metrics",
        "-gpu",
        "host",
        ...ENVIRONMENT_CAMERA_LAUNCH_ARGS,
      ]);
      // Rule 8: capture bounded boot-error tail on pipes, then drain and discard.
      expect(spawnCalls[0]?.[2]).toEqual({ stdio: ["ignore", "pipe", "pipe"] });

      // environment.ini exists with version = 1 and placeholder scene.mode, with no leftover .tmp files.
      const envIni = await readFile(join(avdDir, "environment.ini"), "utf8");
      const placeholderPath = cameraPlaceholderPath("emulator-5562", root);
      expect(envIni).toBe(`version = 1\nscene.mode = imagefile:${placeholderPath}\n`);
      expect((await readdir(avdDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
      expect(await Bun.file(placeholderPath).exists()).toBe(true);
    } finally {
      await rm(avdHome, { recursive: true, force: true });
    }
  });

  test("falls back to imagefile flags for emulator < 36.6.11 and when AVD directory cannot be resolved", async () => {
    const runOldExec = (async (command, args) => {
      if (command === "/sdk/emulator") {
        if ((args as string[]).includes("-version")) {
          return result("Android emulator version 36.6.10.0 (build_id 12345)\n");
        }
        return result("Pixel_8\n");
      }
      const adbCommand = (args as string[]).slice(2).join(" ");
      if (adbCommand === "get-state") return result("device\n");
      if (adbCommand === "shell getprop sys.boot_completed") return result("1\n");
      if (adbCommand === "emu kill") return result("");
      throw new Error(`unexpected adb command: ${adbCommand}`);
    }) as typeof execText;

    const oldCalls: unknown[][] = [];
    const oldLaunch = await startEmulator(
      { avd: "Pixel_8", emulatorPath: "/sdk/emulator", port: 5564, camera: true },
      {
        execText: runOldExec,
        listAllDevices: async () => [],
        spawn: fakeSpawn(oldCalls),
        readAvdDirectory: async () => "/tmp/unused",
      },
    );
    expect(oldLaunch.cameraMode).toBe("imagefile");
    expect(oldCalls[0]?.[1]).toEqual([
      "@Pixel_8",
      "-port",
      "5564",
      "-no-metrics",
      ...cameraLaunchArgs("emulator-5564", "imagefile"),
    ]);

    const missingAvdCalls: unknown[][] = [];
    const missingAvdLaunch = await startEmulator(
      { avd: "Pixel_8", emulatorPath: "/sdk/emulator", port: 5566, camera: true },
      {
        execText: bootingExec(),
        listAllDevices: async () => [],
        spawn: fakeSpawn(missingAvdCalls),
        readEmulatorVersion: async () => [36, 6, 11],
        readAvdDirectory: async () => null,
      },
    );
    expect(missingAvdLaunch.cameraMode).toBe("imagefile");
    expect(missingAvdCalls[0]?.[1]).toEqual([
      "@Pixel_8",
      "-port",
      "5566",
      "-no-metrics",
      ...cameraLaunchArgs("emulator-5566", "imagefile"),
    ]);
  });

  test("removes stale imagefile PNGs and staging files when reusing a serial in environment mode", async () => {
    const serial = "emulator-5562";
    await seedCameraFeeds(serial);
    const staleStaging = `${cameraFeedPath(serial, "back")}.stale.tmp`;
    await writeFile(staleStaging, new Uint8Array([1, 2, 3]));
    expect(await readCameraImage(serial, "back")).not.toBeNull();
    expect(await readCameraImage(serial, "front")).not.toBeNull();

    const avdHome = await mkdtemp(join(tmpdir(), "serve-emu-avd-clean-legacy-"));
    const avdDir = join(avdHome, "Pixel_8.avd");
    await mkdir(avdDir, { recursive: true });
    await writeFile(join(avdHome, "Pixel_8.ini"), `path=${avdDir}\n`, "utf8");

    try {
      const launch = await startEmulator(
        { avd: "Pixel_8", emulatorPath: "/sdk/emulator", port: 5562, camera: true },
        {
          execText: bootingExec(),
          listAllDevices: async () => [],
          spawn: fakeSpawn([]),
          env: { ANDROID_AVD_HOME: avdHome } as NodeJS.ProcessEnv,
          readEmulatorVersion: async () => [37, 2, 13],
        },
      );
      expect(launch.cameraMode).toBe("environment");
      expect(await Bun.file(cameraFeedPath(serial, "back")).exists()).toBe(false);
      expect(await Bun.file(cameraFeedPath(serial, "front")).exists()).toBe(false);
      expect(await Bun.file(staleStaging).exists()).toBe(false);
      expect(await readCameraImage(serial, "back")).toBeNull();
      expect(await readCameraImage(serial, "front")).toBeNull();
    } finally {
      await rm(avdHome, { recursive: true, force: true });
    }
  });

  test("rejects an occupied explicit --emulator-port without disposing or deleting the running AVD's camera files", async () => {
    const serial = "emulator-5554";
    await seedCameraFeeds(serial);
    const backBefore = await readCameraImage(serial, "back");
    expect(backBefore).not.toBeNull();

    const disposed: string[] = [];
    const spawnCalls: unknown[][] = [];
    await expect(
      startEmulator(
        {
          avd: "Pixel_8",
          emulatorPath: "/sdk/emulator",
          port: 5554,
          camera: true,
        },
        {
          execText: bootingExec(),
          listAllDevices: async () => [{ serial: "emulator-5554", state: "device" }],
          spawn: fakeSpawn(spawnCalls),
          readEmulatorVersion: async () => [37, 2, 13],
          disposeCamera: async (s) => {
            disposed.push(s);
          },
        },
      ),
    ).rejects.toThrow("already in use");

    expect(disposed).toEqual([]);
    expect(spawnCalls).toEqual([]);
    expect(await readCameraImage(serial, "back")).toEqual(backBefore);
  });

  test("preserves running AVD camera state and uploaded image when restartAvd fails to stop the emulator", async () => {
    const serial = "emulator-5554";
    await seedCameraFeeds(serial);
    const customImage = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    await writeFile(cameraFeedPath(serial, "back"), customImage);

    const events: string[] = [];
    const runFailingStopExec = (async (command, args) => {
      if (command === "/sdk/emulator") return result("Pixel_8\n");
      const adbCommand = (args as string[]).slice(2).join(" ");
      if (adbCommand === "emu avd name") return result("Pixel_8\n");
      if (adbCommand === "emu kill") {
        events.push("emu-kill");
        return {
          status: 1,
          signal: null,
          stdout: "",
          stderr: "adb emu kill failed",
          timedOut: false,
          error: null,
        };
      }
      throw new Error(`unexpected adb command: ${adbCommand}`);
    }) as typeof execText;

    const disposed: string[] = [];
    const spawnCalls: unknown[][] = [];
    await expect(
      startEmulator(
        {
          avd: "Pixel_8",
          emulatorPath: "/sdk/emulator",
          restartAvd: true,
          camera: true,
        },
        {
          execText: runFailingStopExec,
          listAllDevices: async () => [{ serial, state: "device" }],
          spawn: fakeSpawn(spawnCalls),
          readEmulatorVersion: async () => [37, 2, 13],
          disposeCamera: async (target) => {
            events.push(`dispose:${target}`);
            disposed.push(target);
          },
        },
      ),
    ).rejects.toThrow("Failed to stop emulator-5554");

    expect(events).toEqual(["emu-kill"]);
    expect(disposed).toEqual([]);
    expect(spawnCalls).toEqual([]);
    expect(await readCameraImage(serial, "back")).toEqual(Buffer.from(customImage));
  });

  test("disposes the stopped AVD camera only after stopEmulator and exit complete during restartAvd", async () => {
    const serial = "emulator-5554";
    const events: string[] = [];
    let running = true;
    const runRestartExec = (async (command, args) => {
      if (command === "/sdk/emulator") return result("Pixel_8\n");
      const adbCommand = (args as string[]).slice(2).join(" ");
      if (adbCommand === "emu avd name") return result("Pixel_8\n");
      if (adbCommand === "emu kill") {
        events.push("emu-kill");
        running = false;
        return result("");
      }
      if (adbCommand === "get-state") return result("device\n");
      if (adbCommand === "shell getprop sys.boot_completed") return result("1\n");
      throw new Error(`unexpected adb command: ${adbCommand}`);
    }) as typeof execText;

    const launch = await startEmulator(
      {
        avd: "Pixel_8",
        emulatorPath: "/sdk/emulator",
        restartAvd: true,
        camera: true,
      },
      {
        execText: runRestartExec,
        listAllDevices: async () => {
          events.push(running ? "list:running" : "list:exited");
          return running ? [{ serial, state: "device" }] : [];
        },
        spawn: fakeSpawn([]),
        sleep: async () => {},
        readEmulatorVersion: async () => [36, 1, 9],
        disposeCamera: async (target) => {
          events.push(`dispose:${target}`);
        },
      },
    );

    expect(launch.serial).toBe(serial);
    expect(events.indexOf("emu-kill")).toBeLessThan(events.indexOf("list:exited"));
    expect(events.indexOf("list:exited")).toBeLessThan(events.indexOf(`dispose:${serial}`));
    expect(events.filter((entry) => entry === `dispose:${serial}`)).toHaveLength(1);
  });

  test("falls back to imagefile when avdDir does not exist, while throwing on control chars in camera dir", async () => {
    const missingDirCalls: unknown[][] = [];
    const launch = await startEmulator(
      { avd: "Pixel_8", emulatorPath: "/sdk/emulator", port: 5568, camera: true },
      {
        execText: bootingExec(),
        listAllDevices: async () => [],
        spawn: fakeSpawn(missingDirCalls),
        readEmulatorVersion: async () => [37, 2, 13],
        readAvdDirectory: async () => join(root, "does-not-exist.avd"),
      },
    );
    expect(launch.cameraMode).toBe("imagefile");

    const avdDir = join(root, "Real.avd");
    await mkdir(avdDir, { recursive: true });
    process.env.SERVE_EMU_CAMERA_DIR = `${root}\nbad`;
    await expect(
      startEmulator(
        { avd: "Pixel_8", emulatorPath: "/sdk/emulator", port: 5570, camera: true },
        {
          execText: bootingExec(),
          listAllDevices: async () => [],
          spawn: fakeSpawn([]),
          readEmulatorVersion: async () => [37, 2, 13],
          readAvdDirectory: async () => avdDir,
        },
      ),
    ).rejects.toThrow("control character");

    // Empty SERVE_EMU_CAMERA_DIR falls back to the default absolute feed root.
    process.env.SERVE_EMU_CAMERA_DIR = "";
    expect(isAbsolute(cameraFeedRoot())).toBe(true);

    // Relative SERVE_EMU_CAMERA_DIR resolves to an absolute path in environment.ini.
    const relRoot = relative(process.cwd(), root) || ".";
    process.env.SERVE_EMU_CAMERA_DIR = relRoot;
    expect(isAbsolute(cameraFeedRoot())).toBe(true);
    await prepareEnvironmentCameraLaunch("emulator-5572", avdDir);
    const relEnvIni = await readFile(join(avdDir, "environment.ini"), "utf8");
    const expectedAbsPlaceholder = cameraPlaceholderPath("emulator-5572", resolve(relRoot));
    expect(relEnvIni).toBe(`version = 1\nscene.mode = imagefile:${expectedAbsPlaceholder}\n`);

    // Relative or padded avdDir and padded SERVE_EMU_CAMERA_DIR throw CameraEngineError("unavailable").
    process.env.SERVE_EMU_CAMERA_DIR = `${root} `;
    await expect(prepareEnvironmentCameraLaunch("emulator-5572", avdDir)).rejects.toThrow(
      "leading or trailing whitespace",
    );
    process.env.SERVE_EMU_CAMERA_DIR = root;
    await expect(prepareEnvironmentCameraLaunch("emulator-5572", "relative/avd")).rejects.toThrow(
      "absolute path",
    );
    await expect(prepareEnvironmentCameraLaunch("emulator-5572", ` ${avdDir}`)).rejects.toThrow(
      "leading or trailing whitespace",
    );
  });

  test("validates port and occupancy before stopping an existing AVD on restartAvd, while allowing reuse of its own port", async () => {
    const events: string[] = [];
    let running = true;
    const runExec = (async (command, args) => {
      if (command === "/sdk/emulator") return result("Pixel_8\n");
      const adbCommand = (args as string[]).slice(2).join(" ");
      if (adbCommand === "emu avd name") {
        return result(args[1] === "emulator-5554" ? "Pixel_8\n" : "Pixel_9\n");
      }
      if (adbCommand === "emu kill") {
        events.push(`kill:${args[1]}`);
        running = false;
        return result("");
      }
      if (adbCommand === "get-state") return result("device\n");
      if (adbCommand === "shell getprop sys.boot_completed") return result("1\n");
      throw new Error(`unexpected adb command: ${adbCommand}`);
    }) as typeof execText;

    const devices = [
      { serial: "emulator-5554", state: "device" },
      { serial: "emulator-5556", state: "device" },
    ];
    await expect(
      startEmulator(
        { avd: "Pixel_8", emulatorPath: "/sdk/emulator", restartAvd: true, port: 5556 },
        {
          execText: runExec,
          listAllDevices: async () => devices,
          spawn: fakeSpawn([]),
          disposeCamera: async (s) => {
            events.push(`dispose:${s}`);
          },
        },
      ),
    ).rejects.toThrow("already in use");

    await expect(
      startEmulator(
        { avd: "Pixel_8", emulatorPath: "/sdk/emulator", restartAvd: true, port: 5555 },
        {
          execText: runExec,
          listAllDevices: async () => devices,
          spawn: fakeSpawn([]),
          disposeCamera: async (s) => {
            events.push(`dispose:${s}`);
          },
        },
      ),
    ).rejects.toThrow("even integer");

    expect(events).toEqual([]);

    // Reusing the restarting AVD's own port (5554) succeeds.
    const restarted = await startEmulator(
      { avd: "Pixel_8", emulatorPath: "/sdk/emulator", restartAvd: true, port: 5554 },
      {
        execText: runExec,
        listAllDevices: async () =>
          running ? devices : [{ serial: "emulator-5556", state: "device" }],
        spawn: fakeSpawn([]),
        sleep: async () => {},
        disposeCamera: async (s) => {
          events.push(`dispose:${s}`);
        },
      },
    );
    expect(restarted.serial).toBe("emulator-5554");
    expect(events).toEqual(["kill:emulator-5554", "dispose:emulator-5554"]);
  });

  test("defaults disposeCamera to cameraRegistry.dispose when cameraRegistry is provided without disposeCamera", async () => {
    const registry = createCameraEngineRegistry({ feedRoot: () => root });
    registry.setMode("emulator-5568", "environment");
    expect(registry.hasState("emulator-5568")).toBe(true);

    await startEmulator(
      { avd: "Pixel_8", emulatorPath: "/sdk/emulator", port: 5568, camera: false },
      {
        execText: bootingExec(),
        listAllDevices: async () => [],
        spawn: fakeSpawn([]),
        cameraRegistry: registry,
      },
    );
    expect(registry.hasState("emulator-5568")).toBe(false);
    await registry.disposeAll();
  });
});

describe("emulator version and AVD home helpers", () => {
  test("parses versions and checks >= 36.6.11 boundary", () => {
    expect(parseEmulatorVersion("Android emulator version 37.2.13.0 (build_id 1)")).toEqual([
      37, 2, 13,
    ]);
    expect(parseEmulatorVersion("Android emulator version 36.6.11")).toEqual([36, 6, 11]);
    expect(parseEmulatorVersion("unreadable")).toBeNull();

    expect(emulatorVersionSupportsEnvironment([36, 6, 11])).toBe(true);
    expect(emulatorVersionSupportsEnvironment([36, 7, 0])).toBe(true);
    expect(emulatorVersionSupportsEnvironment([37, 0, 0])).toBe(true);
    expect(emulatorVersionSupportsEnvironment([36, 6, 10])).toBe(false);
    expect(emulatorVersionSupportsEnvironment([36, 1, 9])).toBe(false);
    expect(emulatorVersionSupportsEnvironment([35, 9, 99])).toBe(false);
    expect(emulatorVersionSupportsEnvironment(null)).toBe(false);
  });

  test("resolves AVD home and directory following Android SDK precedence and directory checks", async () => {
    expect(resolveAvdHome({ ANDROID_AVD_HOME: "/custom/avd" }, "/home/u")).toBe("/custom/avd");
    expect(resolveAvdHome({ ANDROID_EMULATOR_HOME: "/custom/emu" }, "/home/u")).toBe(
      join("/custom/emu", "avd"),
    );
    expect(resolveAvdHome({ ANDROID_USER_HOME: "/custom/user" }, "/home/u")).toBe(
      join("/custom/user", "avd"),
    );
    expect(resolveAvdHome({ ANDROID_SDK_HOME: "/custom/sdk" }, "/home/u")).toBe(
      join("/custom/sdk", ".android", "avd"),
    );
    expect(resolveAvdHome({}, "/home/u")).toBe(join("/home/u", ".android", "avd"));

    const home = await realpath(await mkdtemp(join(tmpdir(), "serve-emu-avd-res-")));
    try {
      const avdHome = join(home, "avd");
      const demoDir = join(home, "Demo..9.avd");
      const relDir = join(home, "avd", "Rel.avd");
      await mkdir(avdHome, { recursive: true });
      await mkdir(demoDir, { recursive: true });
      await mkdir(relDir, { recursive: true });
      await writeFile(join(avdHome, "Demo..9.ini"), `path=${demoDir}\n`);
      await writeFile(
        join(avdHome, "Rel.ini"),
        `path=${join(home, "stale-missing")}\npath.rel=avd/Rel.avd\n`,
      );
      await writeFile(join(avdHome, "Missing.ini"), "path.rel=avd/Missing.avd\n");

      expect(await resolveAvdDirectory("Demo..9", { env: { ANDROID_AVD_HOME: avdHome } })).toBe(
        demoDir,
      );
      // Missing `path` falls back to existing `path.rel`.
      expect(await resolveAvdDirectory("@Rel", { env: { ANDROID_AVD_HOME: avdHome } })).toBe(
        relDir,
      );
      expect(await resolveAvdDirectory("Rel", { env: { ANDROID_USER_HOME: home } })).toBe(relDir);
      expect(await resolveAvdDirectory("Missing", { env: { ANDROID_USER_HOME: home } })).toBeNull();
      const expectedFakeAvdDir = resolve("/fake/home", ".android", "avd", "Medium_Phone.avd");
      expect(
        await resolveAvdDirectory("Medium_Phone", {
          env: {},
          homeDir: "/fake/home",
          readText: async () => "path.rel=avd/Medium_Phone.avd\n",
          isDirectory: async (candidate) => candidate === expectedFakeAvdDir,
        }),
      ).toBe(expectedFakeAvdDir);
      expect(
        await resolveAvdDirectory("../escape", { env: { ANDROID_AVD_HOME: avdHome } }),
      ).toBeNull();
      expect(await resolveAvdDirectory("..", { env: { ANDROID_AVD_HOME: avdHome } })).toBeNull();

      // Multi-root ENOENT fallback: missing custom ANDROID_AVD_HOME falls back to default ~/.android/avd.
      const fallbackHome = join(home, "fallback-home");
      const defaultAvdDir = join(fallbackHome, ".android", "avd", "DefaultPhone.avd");
      await mkdir(defaultAvdDir, { recursive: true });
      await writeFile(
        join(fallbackHome, ".android", "avd", "DefaultPhone.ini"),
        `path=${defaultAvdDir}\n`,
      );
      expect(
        await resolveAvdDirectory("DefaultPhone", {
          env: { ANDROID_AVD_HOME: join(home, "nonexistent-avd-root") },
          homeDir: fallbackHome,
        }),
      ).toBe(defaultAvdDir);

      // Relative path=. must be ignored in favor of path.rel; absolute path.rel must be rejected.
      await writeFile(join(avdHome, "RelPathDot.ini"), "path=.\npath.rel=avd/Rel.avd\n");
      expect(await resolveAvdDirectory("RelPathDot", { env: { ANDROID_AVD_HOME: avdHome } })).toBe(
        relDir,
      );
      await writeFile(join(avdHome, "AbsPathRel.ini"), `path=.\npath.rel=${relDir}\n`);
      expect(
        await resolveAvdDirectory("AbsPathRel", { env: { ANDROID_AVD_HOME: avdHome } }),
      ).toBeNull();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("resolves path.rel against dirname(ANDROID_AVD_HOME) instead of an unrelated ANDROID_USER_HOME", async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "serve-emu-avd-rel-")));
    try {
      const customAvdHome = join(base, "custom", "avd");
      const customDemoDir = join(customAvdHome, "Demo.avd");
      const userHome = join(base, "user", ".android");
      const userDemoDir = join(userHome, "avd", "Demo.avd");
      const userOnlyDir = join(userHome, "avd", "OnlyInUser.avd");
      await mkdir(customDemoDir, { recursive: true });
      await mkdir(userDemoDir, { recursive: true });
      await mkdir(userOnlyDir, { recursive: true });

      const stalePath = join(base, "stale-old-location", "Demo.avd");
      await writeFile(
        join(customAvdHome, "Demo.ini"),
        `path=${stalePath}\npath.rel=avd/Demo.avd\n`,
        "utf8",
      );
      await writeFile(
        join(customAvdHome, "OnlyInUser.ini"),
        `path=${join(base, "stale-old-location", "OnlyInUser.avd")}\npath.rel=avd/OnlyInUser.avd\n`,
        "utf8",
      );

      const env = {
        ANDROID_AVD_HOME: customAvdHome,
        ANDROID_USER_HOME: userHome,
      } as NodeJS.ProcessEnv;

      expect(await resolveAvdDirectory("Demo", { env })).toBe(customDemoDir);
      expect(await resolveAvdDirectory("OnlyInUser", { env })).toBeNull();

      const runExec = (async (command, args) => {
        if (command === "/sdk/emulator") {
          if ((args as string[]).includes("-version")) {
            return result("Android emulator version 37.2.13.0 (build_id 16740729)\n");
          }
          return result("Demo\n");
        }
        const adbCommand = (args as string[]).slice(2).join(" ");
        if (adbCommand === "get-state") return result("device\n");
        if (adbCommand === "shell getprop sys.boot_completed") return result("1\n");
        if (adbCommand === "emu kill") return result("");
        throw new Error(`unexpected adb command: ${adbCommand}`);
      }) as typeof execText;

      const launch = await startEmulator(
        { avd: "Demo", emulatorPath: "/sdk/emulator", port: 5572, camera: true },
        {
          execText: runExec,
          listAllDevices: async () => [],
          spawn: fakeSpawn([]),
          env,
        },
      );

      expect(launch.cameraMode).toBe("environment");
      expect(launch.avdDir).toBe(customDemoDir);
      expect(await readFile(join(customDemoDir, "environment.ini"), "utf8")).toBe(
        `version = 1\nscene.mode = imagefile:${cameraPlaceholderPath("emulator-5572", root)}\n`,
      );
      expect(await readdir(userDemoDir)).toEqual([]);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  test("resolves path.rel against the symlink target's parent on POSIX when ANDROID_AVD_HOME is a symlink", async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "serve-emu-avd-symlink-")));
    try {
      const storageAvdHome = join(base, "storage", ".android", "avd");
      const targetAvdDir = join(storageAvdHome, "Demo.avd");
      const workDir = join(base, "work");
      const symlinkAvdHome = join(workDir, "registry");
      await mkdir(targetAvdDir, { recursive: true });
      await mkdir(workDir, { recursive: true });
      await symlink(
        storageAvdHome,
        symlinkAvdHome,
        process.platform === "win32" ? "junction" : "dir",
      );

      await writeFile(
        join(storageAvdHome, "Demo.ini"),
        `path=${join(base, "nonexistent", "Demo.avd")}\npath.rel=avd/Demo.avd\n`,
        "utf8",
      );

      // Also verify the target's parent wins over an identically named sibling beside the link.
      const targetShadowedDir = join(storageAvdHome, "Shadowed.avd");
      const linkSiblingDir = join(workDir, "avd", "Shadowed.avd");
      await mkdir(targetShadowedDir, { recursive: true });
      await mkdir(linkSiblingDir, { recursive: true });
      await writeFile(
        join(storageAvdHome, "Shadowed.ini"),
        `path=${join(base, "nonexistent", "Shadowed.avd")}\npath.rel=avd/Shadowed.avd\n`,
        "utf8",
      );

      const env = { ANDROID_AVD_HOME: symlinkAvdHome } as NodeJS.ProcessEnv;
      expect(await resolveAvdDirectory("Demo", { env, platform: "darwin" })).toBe(targetAvdDir);
      expect(await resolveAvdDirectory("Shadowed", { env, platform: "darwin" })).toBe(
        targetShadowedDir,
      );

      const runExec = (async (command, args) => {
        if (command === "/sdk/emulator") {
          if ((args as string[]).includes("-version")) {
            return result("Android emulator version 37.2.13.0 (build_id 16740729)\n");
          }
          return result("Shadowed\n");
        }
        const adbCommand = (args as string[]).slice(2).join(" ");
        if (adbCommand === "get-state") return result("device\n");
        if (adbCommand === "shell getprop sys.boot_completed") return result("1\n");
        if (adbCommand === "emu kill") return result("");
        throw new Error(`unexpected adb command: ${adbCommand}`);
      }) as typeof execText;

      const launch = await startEmulator(
        { avd: "Shadowed", emulatorPath: "/sdk/emulator", port: 5578, camera: true },
        {
          execText: runExec,
          listAllDevices: async () => [],
          spawn: fakeSpawn([]),
          env,
          platform: "darwin",
        },
      );

      expect(launch.cameraMode).toBe("environment");
      expect(launch.avdDir).toBe(targetShadowedDir);
      expect(await readFile(join(targetShadowedDir, "environment.ini"), "utf8")).toBe(
        `version = 1\nscene.mode = imagefile:${cameraPlaceholderPath("emulator-5578", root)}\n`,
      );
      expect(await readdir(linkSiblingDir)).toEqual([]);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  test("resolves path.rel against the lexical parent on Windows when ANDROID_AVD_HOME is a junction", async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "serve-emu-avd-junction-")));
    try {
      const storageAvdHome = join(base, "storage", ".android", "avd");
      const targetDemoDir = join(storageAvdHome, "Demo.avd");
      const targetOnlyDir = join(storageAvdHome, "TargetOnly.avd");
      const workDir = join(base, "work");
      const lexicalDemoDir = join(workDir, "avd", "Demo.avd");
      const lexicalOnlyDir = join(workDir, "avd", "LexicalOnly.avd");
      const junctionAvdHome = join(workDir, "registry");
      await mkdir(targetDemoDir, { recursive: true });
      await mkdir(targetOnlyDir, { recursive: true });
      await mkdir(lexicalDemoDir, { recursive: true });
      await mkdir(lexicalOnlyDir, { recursive: true });
      await symlink(
        storageAvdHome,
        junctionAvdHome,
        process.platform === "win32" ? "junction" : "dir",
      );

      await writeFile(
        join(storageAvdHome, "Demo.ini"),
        `path=${join(base, "nonexistent", "Demo.avd")}\npath.rel=avd/Demo.avd\n`,
        "utf8",
      );
      await writeFile(
        join(storageAvdHome, "TargetOnly.ini"),
        `path=${join(base, "nonexistent", "TargetOnly.avd")}\npath.rel=avd/TargetOnly.avd\n`,
        "utf8",
      );
      await writeFile(
        join(storageAvdHome, "LexicalOnly.ini"),
        `path=${join(base, "nonexistent", "LexicalOnly.avd")}\npath.rel=avd/LexicalOnly.avd\n`,
        "utf8",
      );

      const env = { ANDROID_AVD_HOME: junctionAvdHome } as NodeJS.ProcessEnv;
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

      const runExec = (async (command, args) => {
        if (command === "/sdk/emulator") {
          if ((args as string[]).includes("-version")) {
            return result("Android emulator version 37.2.13.0 (build_id 16740729)\n");
          }
          return result("Demo\n");
        }
        const adbCommand = (args as string[]).slice(2).join(" ");
        if (adbCommand === "get-state") return result("device\n");
        if (adbCommand === "shell getprop sys.boot_completed") return result("1\n");
        if (adbCommand === "emu kill") return result("");
        throw new Error(`unexpected adb command: ${adbCommand}`);
      }) as typeof execText;

      const launch = await startEmulator(
        { avd: "Demo", emulatorPath: "/sdk/emulator", port: 5580, camera: true },
        {
          execText: runExec,
          listAllDevices: async () => [],
          spawn: fakeSpawn([]),
          env,
          platform: "win32",
        },
      );

      expect(launch.cameraMode).toBe("environment");
      expect(launch.avdDir).toBe(lexicalDemoDir);
      expect(await readFile(join(lexicalDemoDir, "environment.ini"), "utf8")).toBe(
        `version = 1\nscene.mode = imagefile:${cameraPlaceholderPath("emulator-5580", root)}\n`,
      );
      expect(await readdir(targetDemoDir)).toEqual([]);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});

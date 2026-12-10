import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";

import {
  EMULATOR_CAPTURE_PACKAGE,
  installEmulatorCapture,
  lockIsAbandoned,
  npmErrorSummary,
  type InstallCommand,
} from "../emulator-capture-install";

import {
  readEmulatorCapture,
  EMULATOR_CAPTURE_ENV,
  EMULATOR_CAPTURE_BACKEND_ENV,
} from "../emulator-capture";

const LIBRARY = "dist/darwin-arm64/libexpo_emulator_capture.dylib";
const NVIDIA_LIBRARY = "dist/linux-x64/libexpo_emulator_capture_nvidia.so";
const LINUX_LIBRARY = "dist/linux-x64/libexpo_emulator_capture.so";

/** An npm stand-in that writes the package into `--prefix`, as `npm install` would. */
function fakeNpm(
  calls: string[][],
  { withLibrary = true, library = LIBRARY } = {},
): InstallCommand {
  return async (command, args) => {
    calls.push([command, ...args]);
    const prefix = args[args.indexOf("--prefix") + 1]!;
    const packageDirectory = join(prefix, "node_modules", EMULATOR_CAPTURE_PACKAGE);
    await mkdir(join(packageDirectory, library, ".."), { recursive: true });
    if (withLibrary) await writeFile(join(packageDirectory, library), "agent");
    return { status: 0, output: "added 1 package" };
  };
}

async function withCache(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "hub-capture-install-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe("installEmulatorCapture", () => {
  test("installs the pinned version into its own folder, then reuses it", () =>
    withCache(async (baseDirectory) => {
      const calls: string[][] = [];
      const options = { version: "1.2.3", platform: "darwin" as const, baseDirectory };
      const library = await installEmulatorCapture({ ...options, run: fakeNpm(calls) });
      const installDirectory = join(baseDirectory, "tools", EMULATOR_CAPTURE_PACKAGE, "1.2.3");
      expect(library).toBe(
        join(installDirectory, "node_modules", EMULATOR_CAPTURE_PACKAGE, LIBRARY),
      );
      expect(await readFile(join(installDirectory, ".install-complete"), "utf8")).toBe("1.2.3\n");
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain(`${EMULATOR_CAPTURE_PACKAGE}@1.2.3`);
      expect(calls[0]?.slice(0, 2)).toEqual(["npm", "install"]);
      // A package list that npm cached before the release would not have the pinned version.
      expect(calls[0]).toContain("--prefer-online");
      expect(calls[0]).toContain("--ignore-scripts");
      // No staging folder or lock is left behind.
      expect(await readdir(join(baseDirectory, "tools", EMULATOR_CAPTURE_PACKAGE))).toEqual([
        "1.2.3",
      ]);

      expect(await installEmulatorCapture({ ...options, run: fakeNpm(calls) })).toBe(library);
      expect(calls).toHaveLength(1);
    }));

  test("reports npm's output when the install fails, and keeps nothing", () =>
    withCache(async (baseDirectory) => {
      const failing: InstallCommand = async () => ({
        status: 1,
        output: "npm ERR! 404 Not Found - GET https://registry.npmjs.org/expo-emulator-capture",
      });
      await expect(
        installEmulatorCapture({
          version: "9.9.9",
          platform: "darwin",
          baseDirectory,
          run: failing,
        }),
      ).rejects.toThrow(
        "npm install expo-emulator-capture@9.9.9 failed: 404 Not Found - GET https://registry.npmjs.org/expo-emulator-capture",
      );
      expect(await readdir(join(baseDirectory, "tools", EMULATOR_CAPTURE_PACKAGE))).toEqual([]);
    }));

  test("refuses a package without the agent library for this host", () =>
    withCache(async (baseDirectory) => {
      await expect(
        installEmulatorCapture({
          version: "1.2.3",
          platform: "darwin",
          baseDirectory,
          run: fakeNpm([], { withLibrary: false }),
        }),
      ).rejects.toThrow("has no agent library for darwin");
      expect(existsSync(join(baseDirectory, "tools", EMULATOR_CAPTURE_PACKAGE, "1.2.3"))).toBe(
        false,
      );
    }));

  test("runs one install for two Hubs that start at the same time", () =>
    withCache(async (baseDirectory) => {
      const calls: string[][] = [];
      const npm = fakeNpm(calls);
      const slowNpm: InstallCommand = async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return npm(...args);
      };
      const options = {
        version: "1.2.3",
        platform: "darwin" as const,
        baseDirectory,
        run: slowNpm,
      };
      const [first, second] = await Promise.all([
        installEmulatorCapture(options),
        installEmulatorCapture(options),
      ]);
      expect(first).toBe(second);
      expect(calls).toHaveLength(1);
    }));

  test("one of two Hubs takes over a dead owner's lock, and both get one install", () =>
    withCache(async (baseDirectory) => {
      const lock = join(baseDirectory, "tools", EMULATOR_CAPTURE_PACKAGE, "1.2.3.lock");
      await mkdir(lock, { recursive: true });
      // A pid that just exited.
      const dead = spawnSync("true").pid;
      await writeFile(join(lock, "owner"), `${dead} ${hostname()} token-d\n`);
      const calls: string[][] = [];
      const npm = fakeNpm(calls);
      const slowNpm: InstallCommand = async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return npm(...args);
      };
      const options = {
        version: "1.2.3",
        platform: "darwin" as const,
        baseDirectory,
        run: slowNpm,
      };
      const [first, second] = await Promise.all([
        installEmulatorCapture(options),
        installEmulatorCapture(options),
      ]);
      expect(first).toBe(second);
      expect(calls).toHaveLength(1);
    }));

  test("takes over the lock of a Hub that stopped during its install", () =>
    withCache(async (baseDirectory) => {
      const lock = join(baseDirectory, "tools", EMULATOR_CAPTURE_PACKAGE, "1.2.3.lock");
      await mkdir(lock, { recursive: true });
      // Without an owner, a fresh lock is still held.
      expect(await lockIsAbandoned(lock, () => true)).toBe(false);
      await writeFile(join(lock, "owner"), `4242 ${hostname()} token-a\n`);
      expect(await lockIsAbandoned(lock, () => true)).toBe(false);
      expect(await lockIsAbandoned(lock, () => false)).toBe(true);
      // Another host's process cannot be checked from here.
      await writeFile(join(lock, "owner"), "4242 another-host token-b\n");
      expect(await lockIsAbandoned(lock, () => false)).toBe(false);
      // The pid of this test process is alive; a lock that names it is held.
      await writeFile(join(lock, "owner"), `${process.pid} ${hostname()} token-c\n`);
      expect(await lockIsAbandoned(lock)).toBe(false);
    }));

  test("returns the Linux agent on Linux", () =>
    withCache(async (baseDirectory) => {
      const library = await installEmulatorCapture({
        version: "1.2.3",
        platform: "linux",
        baseDirectory,
        run: fakeNpm([], { library: LINUX_LIBRARY }),
      });
      expect(library.endsWith(join(EMULATOR_CAPTURE_PACKAGE, LINUX_LIBRARY))).toBe(true);
    }));

  test("has no agent for hosts other than macOS and Linux", async () => {
    await expect(installEmulatorCapture({ platform: "win32", run: fakeNpm([]) })).rejects.toThrow(
      "has no agent for win32",
    );
  });
});

test("npmErrorSummary keeps npm's first real message", () => {
  expect(
    npmErrorSummary(
      [
        "npm error code ETARGET",
        "npm error notarget No matching version found for expo-emulator-capture@0.0.0.",
        "npm error notarget In most cases you or one of your dependencies are requesting a package version that doesn't exist.",
        "npm error A complete log of this run can be found in: /Users/me/.npm/_logs/debug-0.log",
      ].join("\n"),
    ),
  ).toBe("No matching version found for expo-emulator-capture@0.0.0.");
  expect(
    npmErrorSummary(
      [
        "npm error code ENOTFOUND",
        "npm error syscall getaddrinfo",
        "npm error errno ENOTFOUND",
        "npm error network request to https://registry.npmjs.org/expo-emulator-capture failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org",
        "npm error network This is a problem related to network connectivity.",
      ].join("\n"),
    ),
  ).toBe(
    "request to https://registry.npmjs.org/expo-emulator-capture failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org",
  );
  expect(npmErrorSummary("command not found: npm")).toBe("command not found: npm");
});

test("NVIDIA selection repairs a cache missing only its selected library", () =>
  withCache(async (baseDirectory) => {
    const calls: string[][] = [];
    const options = { version: "1.2.3", platform: "linux" as const, baseDirectory };
    const run: InstallCommand = async (command, args, settings) => {
      const result = await fakeNpm(calls, { library: LINUX_LIBRARY })(command, args, settings);
      const prefix = args[args.indexOf("--prefix") + 1]!;
      await writeFile(
        join(prefix, "node_modules", EMULATOR_CAPTURE_PACKAGE, NVIDIA_LIBRARY),
        "gpu agent",
      );
      return result;
    };
    const software = await installEmulatorCapture({ ...options, run });
    const nvidia = join(software, "..", "libexpo_emulator_capture_nvidia.so");
    await rm(nvidia);
    const capture = readEmulatorCapture(
      { NODE_ENV: "test", [EMULATOR_CAPTURE_ENV]: "1", [EMULATOR_CAPTURE_BACKEND_ENV]: "nvidia" },
      "linux",
      "x64",
      (selected) => installEmulatorCapture({ ...options, ...selected, run }),
    )!;
    const repaired = await capture.library();
    expect(calls).toHaveLength(2);
    expect(repaired).toBe(nvidia);
    expect(await readFile(repaired, "utf8")).toBe("gpu agent");
    expect(await installEmulatorCapture({ ...options, backend: "nvidia", run })).toBe(nvidia);
    expect(calls).toHaveLength(2);
  }));

test("NVIDIA staged validation rejects missing GPU artifacts and preserves the existing cache", () =>
  withCache(async (baseDirectory) => {
    const calls: string[][] = [];
    const options = { version: "1.2.3", platform: "linux" as const, baseDirectory };
    const run = fakeNpm(calls, { library: LINUX_LIBRARY });
    const software = await installEmulatorCapture({ ...options, run });
    await expect(installEmulatorCapture({ ...options, backend: "nvidia", run })).rejects.toThrow(
      "has no NVIDIA agent library",
    );
    expect(await readFile(software, "utf8")).toBe("agent");
    expect(await readdir(join(baseDirectory, "tools", EMULATOR_CAPTURE_PACKAGE))).toEqual([
      "1.2.3",
    ]);
  }));

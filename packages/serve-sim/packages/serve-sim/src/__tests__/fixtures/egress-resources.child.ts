import * as fileSystem from "node:fs";

import { execFile as execFileCallback, execFileSync } from "node:child_process";

import { promisify } from "node:util";
import * as simctlModule from "../../simctl";
import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import {
  existsSync,
  copyFileSync,
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import * as config from "../../capabilities/runtime/config";
import { readLaunchState, writeLaunchState } from "../../capabilities/runtime/state";
import { releaseLaunchState } from "../../capabilities/runtime/manager";
import { launchApp } from "../../launch-app";
import type { SimulatorBootIdentity } from "../../capabilities/runtime/state";
import { useTempStateDir, withShimsAsync } from "../helpers";

const work = mkdtempSync(join(tmpdir(), "serve-sim-egress-resources-"));
const source = join(work, "capability-loader"),
  native = join(work, "egress-guard");
const bootFile = join(work, "boot.json");
const processIdentityFile = join(work, "process-identity.json");

const failingSet = join(work, "failing-set");
const pauseBoot = join(work, "pause-boot"),
  enteredBoot = join(work, "entered-boot");
const udid = "11111111-1111-4111-8111-111111111111";
mkdirSync(source);
mkdirSync(native);
writeFileSync(
  join(source, "libServeSimCapabilityLoader.dylib"),
  "loader fixture, not a native image",
);
writeFileSync(join(native, "libServeSimEgressGuard.dylib"), "guard fixture, not a native image");
const originalFixtureDirectory = process.env.SERVE_SIM_EGRESS_FIXTURE_DIRECTORY;
process.env.SERVE_SIM_EGRESS_FIXTURE_DIRECTORY = work;
for (const [target, fixture] of [
  ["serve-sim-egress-boot-identity", new URL("./egress-boot-fixture.cjs", import.meta.url)],
  ["serve-sim-egress-control", new URL("./egress-control-fixture.cjs", import.meta.url)],
  ["serve-sim-egress-check", new URL("./egress-check-fixture.cjs", import.meta.url)],
] as const) {
  copyFileSync(fixture, join(native, target));
  chmodSync(join(native, target), 0o500);
}
const executeCheck = promisify(execFileCallback);
const originalSimctl = simctlModule.simctl;
mock.module("../../simctl", () => ({
  ...simctlModule,
  simctl: async (args: string[], options?: number) => {
    if (args[0] === "spawn" && args[2]?.endsWith("/serve-sim-egress-check")) {
      const result = await executeCheck(args[2]!, args.slice(3), { encoding: "utf8" });
      return result.stdout;
    }
    return originalSimctl(args, options);
  },
}));
mock.module("../../capabilities/runtime/config", () => ({
  ...config,
  capabilityLoaderDir: () => source,
  capabilityLoaderPath: (device?: string) => {
    const enrolled = device ? readLaunchState(device)?.capabilities.egressGuard : undefined;
    return join(
      enrolled?.resident ? dirname(enrolled.dylib) : source,
      "libServeSimCapabilityLoader.dylib",
    );
  },
}));
const {
  prepareResidentEgress,
  reclaimResidentEgress,
  startResidentEgress,
  bootPreparedResidentEgress,
  checkResidentEgress,
  publishResidentEgressPolicy,
  verifyResidentEgressPolicy,
} = await import("../../egress-resources");
let state: ReturnType<typeof useTempStateDir>;
beforeEach(() => {
  state = useTempStateDir();
  writeFileSync(bootFile, "null");
  rmSync(processIdentityFile, { force: true });
  rmSync(failingSet, { force: true });
  rmSync(pauseBoot, { force: true });
  rmSync(enteredBoot, { force: true });
  rmSync(join(work, "failing-check"), { force: true });
});

test("policy admission requires a fresh Simulator self-check and retains enrollment on failure", async () => {
  await prepareResidentEgress(udid, "passthrough");
  await withShimsAsync({ xcrun: bootShim(join(state.dir, "self-check-boot")) }, async () => {
    await bootPreparedResidentEgress(udid);
  });
  await verifyResidentEgressPolicy(udid, "passthrough");
  await publishResidentEgressPolicy(udid, "block");
  await verifyResidentEgressPolicy(udid, "block");
  const original = readFileSync(config.capabilityConfigPath(udid));
  for (const failure of ["fail", "mode", "generation", "page"]) {
    writeFileSync(join(work, "failing-check"), failure);
    await expect(publishResidentEgressPolicy(udid, "passthrough")).rejects.toThrow(
      failure === "fail" ? "egress-check" : "did not observe",
    );
    expect(readFileSync(config.capabilityConfigPath(udid))).toEqual(original);
    expect(readLaunchState(udid)!.capabilities.egressGuard!.resident!.boot).not.toBeNull();
  }
});

test("required startup prepares, boots and verifies policy as one transaction", async () => {
  await withShimsAsync({ xcrun: bootShim(join(state.dir, "transaction-boot")) }, async () => {
    const boot = await startResidentEgress(udid, "block", () => {});
    expect(boot).toEqual(readLaunchState(udid)!.capabilities.egressGuard!.resident!.boot!);
  });
  await verifyResidentEgressPolicy(udid, "block");
});

test("startup reserves the proved policy before a second process can change it", async () => {
  const log = join(state.dir, "competing-startup");
  const resources = fileURLToPath(new URL("../../egress-resources.ts", import.meta.url));
  const competitor = () =>
    executeCheck(
      process.execPath,
      [
        "-e",
        `await (await import(${JSON.stringify(resources)})).startResidentEgress(${JSON.stringify(udid)}, "passthrough", () => {});`,
      ],
      { timeout: 5000 },
    );

  await withShimsAsync(
    {
      xcrun: bootShim(log, "own", { pid: process.pid, startedAt: "1720000000:42" }),
    },
    async () => {
      await startResidentEgress(udid, "block", () => {});
      await expect(competitor()).rejects.toThrow("belongs to another session");
      await verifyResidentEgressPolicy(udid, "block");
      expect(readLaunchState(udid)?.sessionPids).toEqual([process.pid]);
      const stateModule = fileURLToPath(new URL("../../state.ts", import.meta.url));
      await executeCheck(
        process.execPath,
        [
          "-e",
          `const { inProcessServeSimState, writeServeSimState } = await import(${JSON.stringify(stateModule)}); writeServeSimState(inProcessServeSimState(${JSON.stringify(udid)}, 3200, "/", "127.0.0.1"));`,
        ],
        { timeout: 5000 },
      );

      expect(releaseLaunchState(udid, process.pid)).toBe(true);
      await competitor();
      await verifyResidentEgressPolicy(udid, "passthrough");
    },
  );
  const calls = readFileSync(log, "utf8").trim().split("\n");
  expect(calls.filter((line) => JSON.parse(line).args[1] === "boot")).toHaveLength(1);
});

test.each([false, true])(
  "preboot cancellation restores metadata (previous=%s) and permits retry",
  async (existing) => {
    if (existing) writeLaunchState(udid, { launchArgs: ["--keep"], capabilities: {} });
    const previous = readLaunchState(udid);
    const configPath = config.capabilityConfigPath(udid);
    if (existing) writeFileSync(configPath, "previous config\n");
    let calls = 0;
    const log = join(state.dir, "preboot-cancellation");
    await withShimsAsync({ xcrun: bootShim(log) }, async () => {
      await expect(
        startResidentEgress(udid, "block", () => {
          if (++calls === 2) throw new Error("cancel before boot");
        }),
      ).rejects.toThrow("cancel before boot");
      expect(readLaunchState(udid)).toEqual(previous);
      if (existing) expect(readFileSync(configPath, "utf8")).toBe("previous config\n");
      else expect(existsSync(configPath)).toBe(false);
      expect(readdirSync(state.dir).filter((name) => name.startsWith("egress-"))).toEqual([]);
      expect(existsSync(log)).toBe(false);
      await startResidentEgress(udid, "block", () => {});
    });
    await verifyResidentEgressPolicy(udid, "block");
  },
);

test("transaction cancellation after boot retains exact boot identity and releases the lock", async () => {
  let calls = 0;
  const log = join(state.dir, "cancelled-transaction");
  await withShimsAsync({ xcrun: bootShim(log) }, async () => {
    await expect(
      startResidentEgress(udid, "block", () => {
        if (++calls === 3) throw new Error("transaction cancelled");
      }),
    ).rejects.toThrow("transaction cancelled");
  });
  const guard = readLaunchState(udid)!.capabilities.egressGuard!;
  expect(guard.resident!.boot).toEqual({ pid: 5678, startedAt: "1720000000:42" });
  expect(existsSync(guard.dylib)).toBe(true);
  expect(existsSync(guard.env!.SERVE_SIM_EGRESS_POLICY_FILE!)).toBe(true);
  expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
  const { withLaunchStateLock } = await import("../../capabilities/runtime/lock");
  let acquired = false;
  await withLaunchStateLock(udid, async () => {
    acquired = true;
  });
  expect(acquired).toBe(true);
});

test("a confirmed xcrun spawn failure restores preboot metadata and permits retry", async () => {
  const previous = { launchArgs: ["--keep"], capabilities: {} };
  writeLaunchState(udid, previous);
  const configPath = config.capabilityConfigPath(udid);
  writeFileSync(configPath, "previous config\n");
  const path = process.env.PATH;
  const tools = join(state.dir, "without-xcrun");
  mkdirSync(tools);
  const node = execFileSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).trim();
  symlinkSync(node, join(tools, "node"));
  try {
    process.env.PATH = tools;
    await expect(startResidentEgress(udid, "block", () => {})).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    process.env.PATH = path;
  }
  expect(readLaunchState(udid)).toEqual(previous);
  expect(readFileSync(configPath, "utf8")).toBe("previous config\n");
  expect(readdirSync(state.dir).some((name) => name.startsWith("egress-"))).toBe(false);
  await withShimsAsync({ xcrun: bootShim(join(state.dir, "retry-boot")) }, async () => {
    await startResidentEgress(udid, "block", () => {});
  });
  await verifyResidentEgressPolicy(udid, "block");
});

test("a started xcrun that fails without a boot identity retains enrollment", async () => {
  const log = join(state.dir, "started-xcrun");
  await withShimsAsync({ xcrun: bootShim(log, "already-booted") }, async () => {
    await expect(startResidentEgress(udid, "block", () => {})).rejects.toThrow("Booted");
  });
  expect(existsSync(log)).toBe(true);
  const guard = readLaunchState(udid)!.capabilities.egressGuard!;
  expect(guard.resident!.boot).toBeNull();
  expect(existsSync(guard.env!.SERVE_SIM_EGRESS_POLICY_FILE!)).toBe(true);
});

test.each([false, true])(
  "a rejected boot environment restores preboot state and permits retry (previous=%s)",
  async (existing) => {
    if (existing) writeLaunchState(udid, { launchArgs: ["--keep"], capabilities: {} });
    const previous = readLaunchState(udid);
    const configPath = config.capabilityConfigPath(udid);
    if (existing) writeFileSync(configPath, "previous config\n");
    const original = process.env.SERVE_SIM_ADDITIONAL_DYLIBS;
    const log = join(state.dir, "rejected-boot-environment");
    try {
      process.env.SERVE_SIM_ADDITIONAL_DYLIBS = join(state.dir, "missing.dylib");
      await withShimsAsync({ xcrun: bootShim(log) }, async () => {
        await expect(startResidentEgress(udid, "block", () => {})).rejects.toThrow(
          "SERVE_SIM_ADDITIONAL_DYLIBS needs absolute paths",
        );
        expect(existsSync(log)).toBe(false);
        expect(readLaunchState(udid)).toEqual(previous);
        if (existing) expect(readFileSync(configPath, "utf8")).toBe("previous config\n");
        else expect(existsSync(configPath)).toBe(false);
        expect(readdirSync(state.dir).filter((name) => name.startsWith("egress-"))).toEqual([]);
        delete process.env.SERVE_SIM_ADDITIONAL_DYLIBS;
        await startResidentEgress(udid, "block", () => {});
      });
      await verifyResidentEgressPolicy(udid, "block");
    } finally {
      if (original === undefined) delete process.env.SERVE_SIM_ADDITIONAL_DYLIBS;
      else process.env.SERVE_SIM_ADDITIONAL_DYLIBS = original;
    }
  },
);

test("a failed artifact copy removes its partial destination and permits retry", async () => {
  const copy = spyOn(fileSystem, "copyFileSync").mockImplementationOnce((_source, destination) => {
    writeFileSync(destination, "partial artifact");
    throw new Error("partial artifact copy failed");
  });
  let failure: unknown;
  try {
    await prepareResidentEgress(udid, "block");
  } catch (error) {
    failure = error;
  } finally {
    copy.mockRestore();
  }
  expect(readdirSync(state.dir).filter((name) => name.startsWith("egress-"))).toEqual([]);
  expect(String(failure)).toContain("partial artifact copy failed");
  expect(readLaunchState(udid)).toBeNull();
  expect(existsSync(config.capabilityConfigPath(udid))).toBe(false);
  expect(await prepareResidentEgress(udid, "block")).toBe(true);
});

test("if launch-state rollback fails, the startup record and its assets still agree", async () => {
  const target = join(state.dir, `launch-${udid}.json`);
  const rename = fileSystem.renameSync;
  let calls = 0;
  const restore = spyOn(fileSystem, "renameSync").mockImplementation((from, to) => {
    if (to === target && calls === 2) throw new Error("metadata restore rejected");
    rename(from, to);
  });
  try {
    const error = await startResidentEgress(udid, "block", () => {
      if (++calls === 2) throw new Error("startup cancelled");
    }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors.map((cause: unknown) => String(cause))).toEqual([
      "Error: startup cancelled",
      "Error: metadata restore rejected",
    ]);
    const guard = readLaunchState(udid)!.capabilities.egressGuard!;
    expect(readFileSync(config.capabilityConfigPath(udid), "utf8")).toContain(guard.dylib);
    expect(existsSync(guard.dylib)).toBe(true);
  } finally {
    restore.mockRestore();
  }
});

for (const shutdown of ["direct", "grid", "owned", "release", "retirement"] as const) {
  test(`resident ${shutdown} shutdown refuses before local or native changes`, async () => {
    await prepareResidentEgress(udid, "passthrough");
    const { shutdownDevice } = await import("../../device");
    const { stopDeviceInProcess, retireDevicesInBackground } =
      await import("../../device-lifecycle");
    const { releaseSession } = await import("../../capabilities/runtime/manager");
    const { writeServeSimState, gridDeviceState, stateFileForDevice } = await import("../../state");
    writeServeSimState(gridDeviceState(udid, 3200, "/"));
    const discovery = readFileSync(stateFileForDevice(udid));
    const metadata = readFileSync(join(state.dir, `launch-${udid}.json`));
    const startup = readFileSync(config.capabilityConfigPath(udid));
    const prepared = new Set([udid]);
    const log = join(state.dir, "shutdown-calls");
    let released = false;
    const invoke = async () => {
      switch (shutdown) {
        case "direct":
          return shutdownDevice(udid);
        case "grid":
          return stopDeviceInProcess(udid);
        case "owned":
          return stopDeviceInProcess(udid, process.pid);
        case "release":
          return releaseSession(
            udid,
            process.pid,
            () => {
              released = true;
            },
            { shutdown: true },
          );
        case "retirement":
          return retireDevicesInBackground([udid], process.pid, prepared);
      }
    };
    await withShimsAsync({ xcrun: bootShim(log) }, async () => {
      if (shutdown === "release") {
        // Persistent resident enrollment already refuses generic ownership release.
        await expect(invoke()).rejects.toThrow(
          `Cannot use Simulator ${udid}: another session still owns it.`,
        );
      } else {
        await expect(invoke()).rejects.toThrow(/Simulator (shutdown|retirement) is unavailable/);
      }
    });
    expect(existsSync(log)).toBe(false);
    expect(released).toBe(false);
    expect(prepared.has(udid)).toBe(true);
    expect(readFileSync(stateFileForDevice(udid))).toEqual(discovery);
    expect(readFileSync(join(state.dir, `launch-${udid}.json`))).toEqual(metadata);
    expect(readFileSync(config.capabilityConfigPath(udid))).toEqual(startup);
  });
}

test("transaction reuses a live boot and publishes the requested policy without booting", async () => {
  await withShimsAsync(
    {
      xcrun: bootShim(join(state.dir, "first-transaction"), "own", {
        pid: process.pid,
        startedAt: "1720000000:42",
      }),
    },
    async () => {
      await startResidentEgress(udid, "passthrough", () => {});
    },
  );
  const before = readLaunchState(udid)!.capabilities.egressGuard!;
  const boot = await startResidentEgress(udid, "block", () => {});
  expect(boot).toEqual(before.resident!.boot!);
  expect(readLaunchState(udid)!.capabilities.egressGuard!.env).toEqual(before.env);
  await verifyResidentEgressPolicy(udid, "block");
});

test("right-panel policy actions require current ownership and never enroll a device", async () => {
  const { runHostActionAsync } = await import("../../host-actions");
  const action = (name: string, enabled?: boolean) =>
    runHostActionAsync(
      {
        action: name,
        params: { udid, ...(enabled === undefined ? {} : { enabled }) },
      },
      "unused",
    );
  expect(JSON.parse((await action("egress.status")).stdout)).toEqual({ available: false });
  expect((await action("egress.set", true)).exitCode).toBe(1);
  expect(readLaunchState(udid)).toBeNull();
  await prepareResidentEgress(udid, "passthrough");
  await withShimsAsync({ xcrun: bootShim(join(state.dir, "panel-boot")) }, async () => {
    await bootPreparedResidentEgress(udid);
  });
  const enrolled = readLaunchState(udid)!;
  const page = enrolled.capabilities.egressGuard!.env!.SERVE_SIM_EGRESS_POLICY_FILE!;
  const before = readFileSync(page);
  expect(JSON.parse((await action("egress.status")).stdout)).toEqual({ available: false });
  expect((await action("egress.set", true)).stderr).toContain("does not own");
  expect(readFileSync(page)).toEqual(before);
  writeLaunchState(udid, { ...enrolled, sessionPids: [process.pid] });
  expect(JSON.parse((await action("egress.status")).stdout)).toEqual({
    available: true,
    enabled: false,
  });
  expect(JSON.parse((await action("egress.set", true)).stdout)).toEqual({
    available: true,
    enabled: true,
  });
  expect(JSON.parse((await action("egress.set", false)).stdout)).toEqual({
    available: true,
    enabled: false,
  });
  const shared = readLaunchState(udid)!;
  const unchanged = readFileSync(page);
  for (const sessionPids of [[process.ppid], [process.pid, process.ppid]]) {
    writeLaunchState(udid, { ...shared, sessionPids });
    expect(JSON.parse((await action("egress.status")).stdout)).toEqual({ available: false });
    expect((await action("egress.set", true)).stderr).toContain("another session");
    expect(readFileSync(page)).toEqual(unchanged);
  }
  writeLaunchState(udid, shared);
  writeFileSync(join(work, "failing-check"), "fail");
  expect((await action("egress.set", true)).exitCode).toBe(1);
  expect(readLaunchState(udid)!.capabilities.egressGuard!.resident).toEqual(
    enrolled.capabilities.egressGuard!.resident,
  );
  await expect(
    runHostActionAsync({ action: "egress.set", params: { udid: "all", enabled: true } }, "unused"),
  ).rejects.toThrow("simulator udid");
  await expect(
    runHostActionAsync({ action: "egress.set", params: { udid, enabled: "true" } }, "unused"),
  ).rejects.toThrow();
  rmSync(join(dirname(page), "serve-sim-egress-control"));
  const missingArtifact = await action("egress.status");
  expect(missingArtifact.exitCode).toBe(1);
  expect(missingArtifact.stderr).toContain("<state>/");
  expect(missingArtifact.stderr).not.toContain(state.dir);
});
afterEach(() => state.restore());
afterAll(() => {
  mock.restore();
  if (originalFixtureDirectory === undefined) delete process.env.SERVE_SIM_EGRESS_FIXTURE_DIRECTORY;
  else process.env.SERVE_SIM_EGRESS_FIXTURE_DIRECTORY = originalFixtureDirectory;
  rmSync(work, { recursive: true, force: true });
});

for (const mode of ["passthrough", "block"] as const) {
  test(`explicit ${mode} enrolls before boot and retains the same page through release`, async () => {
    await prepareResidentEgress(udid, mode);
    const cap = readLaunchState(udid)!.capabilities.egressGuard!;
    const page = cap.env!.SERVE_SIM_EGRESS_POLICY_FILE!;
    const inode = lstatSync(page).ino;
    expect(cap.resident?.boot).toBeNull();
    expect(cap.resident?.warmupPolicy).toBe(mode);
    expect(readFileSync(config.capabilityConfigPath(udid), "utf8")).toContain(
      `startup\tprocess\t${cap.dylib}\tSERVE_SIM_EGRESS_POLICY_FILE=${page}`,
    );
    writeFileSync(bootFile, JSON.stringify({ pid: 1234, startedAt: "1720000000:42" }));
    await bootFixture();
    expect((await checkResidentEgress(udid)).resident?.boot).toEqual({
      pid: 1234,
      startedAt: "1720000000:42",
    });
    await publishResidentEgressPolicy(udid, mode === "block" ? "passthrough" : "block");
    expect(releaseLaunchState(udid, process.pid)).toBe(true);
    expect(lstatSync(page).ino).toBe(inode);
    expect(readFileSync(config.capabilityConfigPath(udid), "utf8")).toContain(
      `SERVE_SIM_EGRESS_POLICY_FILE=${page}`,
    );
    writeFileSync(bootFile, JSON.stringify({ pid: 1234, startedAt: "1720000001:42" }));
    await expect(checkResidentEgress(udid)).rejects.toThrow("boot changed");
    expect(existsSync(page)).toBe(true);
  });
}

test("already booted uninstrumented devices cannot be retrofitted", async () => {
  writeFileSync(bootFile, JSON.stringify({ pid: 1234, startedAt: "1720000000:42" }));
  await expect(prepareResidentEgress(udid, "block")).rejects.toThrow("already-booted");
  expect(readdirSync(state.dir)).not.toContain(`launch-${udid}.json`);
});

test("failed preboot publication restores ordinary config and removes only the new child", async () => {
  const old = "user\t/camera.dylib\t\t0\n";
  writeFileSync(config.capabilityConfigPath(udid), old);
  const sentinel = join(state.dir, "sentinel");
  writeFileSync(sentinel, "preserve");
  mkdirSync(`${config.capabilityConfigPath(udid)}.${process.pid}.tmp`);
  await expect(prepareResidentEgress(udid, "block")).rejects.toThrow();
  expect(readFileSync(config.capabilityConfigPath(udid), "utf8")).toBe(old);
  expect(readFileSync(sentinel, "utf8")).toBe("preserve");
  expect(readdirSync(state.dir).filter((name) => name.startsWith("egress-"))).toHaveLength(0);
});

test("policy failure and failed blocking cleanup preserve both errors and the mapping", async () => {
  await prepareResidentEgress(udid, "passthrough");
  writeFileSync(bootFile, JSON.stringify({ pid: 1234, startedAt: "1720000000:42" }));
  await bootFixture();
  const page = readLaunchState(udid)!.capabilities.egressGuard!.env!.SERVE_SIM_EGRESS_POLICY_FILE!;
  const inode = lstatSync(page).ino;
  writeFileSync(failingSet, "fail");
  const error = await publishResidentEgressPolicy(udid, "block").catch((error: unknown) => error);
  expect(error).toBeInstanceOf(AggregateError);
  expect((error as AggregateError).errors).toHaveLength(2);
  expect(
    (error as AggregateError).errors.every((cause: unknown) =>
      String(cause).includes("fixture set failed"),
    ),
  ).toBe(true);
  expect(lstatSync(page).ino).toBe(inode);
  expect(readLaunchState(udid)!.capabilities.egressGuard!.resident).toBeDefined();
});

test("valid page and native identity cannot hide a missing startup record", async () => {
  await prepareResidentEgress(udid, "passthrough");
  writeFileSync(bootFile, JSON.stringify({ pid: 1234, startedAt: "1720000000:42" }));
  await bootFixture();
  rmSync(config.capabilityConfigPath(udid));
  await expect(checkResidentEgress(udid)).rejects.toThrow("startup record");
  expect(existsSync(config.capabilityConfigPath(udid))).toBe(false);
});

test("middleware observes a matching resident boot without issuing another boot", async () => {
  await prepareResidentEgress(udid, "passthrough");
  writeFileSync(bootFile, JSON.stringify({ pid: 1234, startedAt: "1720000000:42" }));
  await bootFixture();
  const nativeLog = join(state.dir, "middleware-calls");
  const { withShimsAsync } = await import("../helpers");
  const { startDeviceInProcess } = await import("../../middleware");
  await withShimsAsync(
    {
      xcrun: `#!/usr/bin/env node
const fs=require('fs'),args=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(nativeLog)},JSON.stringify(args)+'\\n');
if(args[1]==='bootstatus') process.exit(42);
console.log(JSON.stringify({devices:{}}));
`,
    },
    async () => {
      await expect(startDeviceInProcess(udid, 12345, "/")).rejects.toThrow();
    },
  );
  const calls = readFileSync(nativeLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  expect(calls.some((args) => args[1] === "boot")).toBe(false);
  expect(calls.some((args) => args[1] === "bootstatus")).toBe(true);
  expect(
    calls.filter((args) => args[1] === "bootstatus").every((args) => !args.includes("-b")),
  ).toBe(true);
});

test("another live session cannot change resident policy", async () => {
  await prepareResidentEgress(udid, "passthrough");
  writeFileSync(bootFile, JSON.stringify({ pid: 1234, startedAt: "1720000000:42" }));
  await bootFixture();
  const current = readLaunchState(udid)!;
  writeLaunchState(udid, { ...current, sessionPids: [process.ppid] });
  const page = current.capabilities.egressGuard!.env!.SERVE_SIM_EGRESS_POLICY_FILE!;
  const before = readFileSync(page);
  await expect(publishResidentEgressPolicy(udid, "block")).rejects.toThrow("another session");
  expect(readFileSync(page)).toEqual(before);
});

test("another live preview without a session PID prevents enrollment and policy changes", async () => {
  const { stateFileForDevice } = await import("../../state");
  const preview = stateFileForDevice(udid);
  const other = JSON.stringify({ pid: process.ppid });
  writeFileSync(preview, other);
  await expect(prepareResidentEgress(udid, "block")).rejects.toThrow("another session");
  expect(readLaunchState(udid)).toBeNull();
  rmSync(preview);
  await prepareResidentEgress(udid, "passthrough");
  await withShimsAsync({ xcrun: bootShim(join(state.dir, "preview-owner-boot")) }, () =>
    bootPreparedResidentEgress(udid),
  );
  writeFileSync(preview, other);
  await expect(publishResidentEgressPolicy(udid, "block")).rejects.toThrow("another session");
  await verifyResidentEgressPolicy(udid, "passthrough");
});

test("corrupt ownership metadata prevents enrollment even without an existing guard", async () => {
  const file = join(state.dir, `launch-${udid}.json`);
  writeFileSync(file, "{");
  await expect(prepareResidentEgress(udid, "block")).rejects.toThrow("ownership");
  expect(readFileSync(file, "utf8")).toBe("{");
  expect(existsSync(config.capabilityConfigPath(udid))).toBe(false);
});

for (const operation of ["loader arming", "preview app launch"] as const) {
  test(`${operation} refuses to publish if reading launchctl crosses a boot replacement`, async () => {
    await prepareResidentEgress(udid, "passthrough");
    writeFileSync(bootFile, JSON.stringify({ pid: 1234, startedAt: "1720000000:42" }));
    await bootFixture();
    const { rearmCapabilityLoader } = await import("../../capabilities/runtime/manager");
    const log = join(state.dir, "loader-native-calls");
    const configPath = config.capabilityConfigPath(udid);
    const before = readFileSync(configPath);
    await withShimsAsync(
      {
        xcrun: `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
fs.writeFileSync(${JSON.stringify(bootFile)}, JSON.stringify({pid:1234,startedAt:"1720000001:42"}));
`,
      },
      async () => {
        if (operation === "loader arming") {
          await expect(rearmCapabilityLoader(udid)).rejects.toThrow("boot changed");
        } else {
          const { runHostActionAsync } = await import("../../host-actions");
          const result = await runHostActionAsync(
            { action: "app.launch", params: { udid, bundleId: "com.example.test" } },
            "unused",
          );
          expect(result.exitCode).toBe(1);
          expect(result.stderr).toContain("boot changed");
        }
      },
    );
    expect(readFileSync(configPath)).toEqual(before);
    const calls = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(calls).toHaveLength(2);
    expect(calls.every((args) => args[4] === "getenv")).toBe(true);
  });
}

test.each(["before approval", "during approval", "missing metadata", "no replacement"])(
  "standalone app.openUrl only uses the enrolled boot (%s)",
  async (when) => {
    const boot = { pid: 1234, startedAt: "1720000000:42" };
    const replacement = JSON.stringify({ ...boot, startedAt: "1720000001:42" });
    await prepareResidentEgress(udid, "passthrough");
    writeFileSync(bootFile, JSON.stringify(boot));
    await bootFixture();
    const { runHostActionAsync } = await import("../../host-actions");
    const log = join(state.dir, "open-url-commands");
    writeFileSync(log, "");
    if (when === "before approval") writeFileSync(bootFile, replacement);
    if (when === "missing metadata") rmSync(join(state.dir, `launch-${udid}.json`));
    await withShimsAsync(
      {
        xcrun: `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, (args[1] === "spawn" ? args[3] : args[1]) + "\\n");
if (${when === "during approval"} && args[3] === "defaults") {
  fs.writeFileSync(${JSON.stringify(bootFile)}, ${JSON.stringify(replacement)});
}
`,
      },
      async () => {
        const result = await runHostActionAsync(
          {
            action: "app.openUrl",
            params: { udid, bundleId: "com.example.test", url: "example://screen" },
          },
          "unused",
        );
        const calls = readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
        if (when === "no replacement") {
          expect(result.exitCode).toBe(0);
          expect(calls).toEqual(["defaults", "openurl"]);
        } else {
          expect(result.exitCode).toBe(1);
          const expectedError =
            when === "missing metadata"
              ? "launch metadata is unavailable"
              : "Simulator boot changed";
          expect(result.stderr).toContain(expectedError);
          expect(calls).toEqual(when === "during approval" ? ["defaults"] : []);
        }
      },
    );
  },
);

test("a replacement boot during the wait cannot run callbacks or publish ready", async () => {
  await prepareResidentEgress(udid, "passthrough");
  writeFileSync(bootFile, JSON.stringify({ pid: 1234, startedAt: "1720000000:42" }));
  await bootFixture();
  const { withShimsAsync } = await import("../helpers");
  const { startDeviceInProcess } = await import("../../middleware");
  const { stateFileForDevice } = await import("../../state");
  let applied = false;
  await withShimsAsync(
    {
      xcrun: `#!/usr/bin/env node
if(process.argv[3]==='bootstatus') require('fs').writeFileSync(${JSON.stringify(bootFile)},JSON.stringify({pid:1234,startedAt:'1720000001:42'}));
`,
    },
    async () => {
      await expect(
        startDeviceInProcess(udid, 12345, "/", undefined, undefined, async () => {
          applied = true;
        }),
      ).rejects.toThrow("boot changed");
    },
  );
  expect(applied).toBe(false);
  expect(existsSync(stateFileForDevice(udid))).toBe(false);
});

for (const replacement of ["before-callback", "during-callback", "none"] as const) {
  test(`resident startup brackets callback execution with boot identity checks: ${replacement}`, async () => {
    await prepareResidentEgress(udid, "passthrough");
    writeFileSync(bootFile, JSON.stringify({ pid: 1234, startedAt: "1720000000:42" }));
    await bootFixture();
    const device = await import("../../device");
    const { startDeviceInProcess } = await import("../../device-lifecycle");
    const { stateFileForDevice } = await import("../../state");
    const originalBoot = device.bootDevice;
    const changeBoot = () => {
      writeFileSync(bootFile, JSON.stringify({ pid: 1234, startedAt: "1720000001:42" }));
    };
    const boot = spyOn(device, "bootDevice").mockImplementation(async (target, options) => {
      await originalBoot(target, options);
      if (replacement === "before-callback") changeBoot();
    });
    let applied = false;
    try {
      await withShimsAsync({ xcrun: bootShim(join(state.dir, "callback-boot")) }, async () => {
        const started = startDeviceInProcess(udid, 12345, "/", undefined, undefined, async () => {
          applied = true;
          if (replacement === "during-callback") changeBoot();
        });
        if (replacement === "none") await started;
        else await expect(started).rejects.toThrow("boot changed");
      });
      expect(applied).toBe(replacement !== "before-callback");
      expect(existsSync(stateFileForDevice(udid))).toBe(replacement === "none");
    } finally {
      boot.mockRestore();
    }
  });
}

test("app startup skips launch and native rollback when a replacement follows termination", async () => {
  await prepareResidentEgress(udid, "passthrough");
  const boot = { pid: 1234, startedAt: "1720000000:42" };
  writeFileSync(bootFile, JSON.stringify(boot));
  await bootFixture();
  const before = readLaunchState(udid);
  const configBefore = readFileSync(config.capabilityConfigPath(udid));
  const log = join(state.dir, "app-boot-commands");
  const error = await withShimsAsync(
    {
      xcrun: `#!/usr/bin/env node
const fs=require('fs'), args=process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)},args.join(' ')+'\\n');
if (args[1]==='terminate') fs.writeFileSync(${JSON.stringify(bootFile)},${JSON.stringify(JSON.stringify({ ...boot, startedAt: "1720000001:42" }))});
`,
    },
    () => launchApp(udid, { bundleId: "com.example.fixture", restart: true, residentBoot: boot }),
  ).catch((error: unknown) => error);
  expect(error).toBeInstanceOf(AggregateError);
  expect((error as AggregateError).errors.map(String)).toEqual([
    expect.stringContaining("Simulator boot changed"),
    expect.stringContaining("Skipped launch environment rollback"),
  ]);
  expect(readFileSync(log, "utf8").trim().split("\n").at(-1)).toBe(
    `simctl terminate ${udid} com.example.fixture`,
  );
  expect(readLaunchState(udid)).toEqual(before);
  expect(readFileSync(config.capabilityConfigPath(udid))).toEqual(configBefore);
});

// Exercise the existing private owner channel, with only the boot/controller executables modeled.
async function ownerFixture(
  run: (value: {
    adopt(policy?: "block" | "passthrough"): Promise<unknown>;
    configured(): number;
    ownerFile: string;
    raw(policy?: "block" | "passthrough"): Promise<Record<string, unknown>>;
    disconnectDuringPreflight(): Promise<void>;
  }) => Promise<void>,
  configure?: (verifyBoot?: () => Promise<void>) => Promise<void | (() => void)>,
  defaultEgressBoot?: SimulatorBootIdentity,
) {
  const { resolve } = await import("node:path");
  const { adoptSession, bootSession, sessionEnvironment, sessionOwnerFile, startSessionOwner } =
    await import("../../session-owner");
  const { inProcessServeSimState, stateDir, writeServeSimState } = await import("../../state");
  const { DEFAULT_STREAM_ENCODER_SETTINGS } = await import("../../stream-settings");
  let configured = 0;
  const identity = {
    version: "fixture",
    pid: process.pid,
    device: udid,
    bootSession: bootSession(),
    host: "127.0.0.1",
    port: 3200,
    stateDirectory: resolve(stateDir()),
    temporaryDirectory: resolve(tmpdir()),
    environment: sessionEnvironment(),
  };
  const owner = await startSessionOwner(
    udid,
    () => identity,
    async (_configuration, _signal, verifyBoot) => {
      configured++;
      return configure?.(verifyBoot);
    },
    undefined,
    defaultEgressBoot,
  );
  writeServeSimState({ ...inProcessServeSimState(udid, 3200), token: "preview-token" });
  const directory = JSON.parse(readFileSync(sessionOwnerFile(3200), "utf8")).directory;
  const secret = readFileSync(join(directory, "authority"), "utf8");
  const configuration = (egressPolicy?: "block" | "passthrough") => ({
    stream: { transport: "webrtc", codec: "h264", ...DEFAULT_STREAM_ENCODER_SETTINGS },
    corsOrigins: [],
    frameAncestors: [],
    disableShare: false,
    networkCapture: false,
    networkCaptureFields: [],
    egressPolicy,
  });
  const { createConnection } = await import("node:net");
  const connect = () => createConnection(join(directory, "control.sock"));
  const body = (policy?: "block" | "passthrough") =>
    JSON.stringify({
      secret,
      method: "configure",
      identity,
      configuration: configuration(policy),
    }) + "\n";
  try {
    await run({
      ownerFile: sessionOwnerFile(3200),
      raw: (policy) =>
        new Promise((resolve, reject) => {
          const socket = connect();
          let data = "";
          socket.setTimeout(3000, () => socket.destroy(new Error("owner fixture timeout")));
          socket.on("error", reject);
          socket.once("connect", () => socket.write(body(policy)));
          socket.on("data", (chunk) => {
            data += chunk;
            if (data.includes("\n")) {
              const response = JSON.parse(data);
              socket.once("close", () => resolve(response));
              socket.destroy();
            }
          });
        }),
      disconnectDuringPreflight: async () => {
        writeFileSync(pauseBoot, "pause");
        const socket = connect();
        try {
          await new Promise<void>((resolve, reject) => {
            socket.once("error", reject);
            socket.once("connect", () => {
              socket.write(body("block"));
              resolve();
            });
          });
          const deadline = Date.now() + 3000;
          while (!existsSync(enteredBoot)) {
            if (Date.now() > deadline) throw new Error("preflight did not enter boot check");
            await new Promise((r) => setTimeout(r, 5));
          }
          const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
          socket.destroy();
          await closed;
          // Deliver the peer close before allowing its blocked preflight to resume.
          await new Promise((r) => setTimeout(r, 20));
        } finally {
          socket.destroy();
          rmSync(pauseBoot, { force: true });
        }
        const { withLaunchStateLock } = await import("../../capabilities/runtime/lock");
        await withLaunchStateLock(udid, async () => {});
      },
      configured: () => configured,
      adopt: (egressPolicy) =>
        adoptSession(udid, "fixture", "127.0.0.1", 3200, {
          stream: { transport: "webrtc", codec: "h264", ...DEFAULT_STREAM_ENCODER_SETTINGS },
          corsOrigins: [],
          frameAncestors: [],
          disableShare: false,
          networkCapture: false,
          networkCaptureFields: [],
          egressPolicy,
        }),
    });
  } finally {
    owner.close();
  }
}

test.each([undefined, "block"] as const)(
  "an automatically enrolled orphan adopts the same boot with policy %s",
  async (policy) => {
    const { requiredEgressStartup } = await import("../../egress");
    const log = join(state.dir, "orphan-boot");
    const boot = { pid: 5678, startedAt: "1720000000:42" };
    await withShimsAsync({ xcrun: bootShim(log, "own", boot) }, async () => {
      expect(
        await requiredEgressStartup(udid, undefined, () => {}, { defaultWarmup: true }),
      ).toEqual(boot);
    });
    const guard = await checkResidentEgress(udid);
    const page = guard.env.SERVE_SIM_EGRESS_POLICY_FILE;
    const before = readFileSync(page);
    await ownerFixture(
      async ({ adopt, raw, configured, ownerFile }) => {
        const replacement = { ...boot, startedAt: "1720000001:42" };
        const launch = readLaunchState(udid)!;
        writeLaunchState(udid, {
          ...launch,
          capabilities: {
            ...launch.capabilities,
            egressGuard: { ...guard, resident: { ...guard.resident, boot: replacement } },
          },
        });
        writeFileSync(bootFile, JSON.stringify(replacement));
        await expect(adopt(policy)).rejects.toThrow("boot changed");
        expect(await raw(policy)).toEqual({ ok: false, error: "session_configuration_failed" });
        expect(configured()).toBe(0);
        expect(existsSync(ownerFile)).toBe(true);
        writeLaunchState(udid, launch);
        writeFileSync(bootFile, JSON.stringify(boot));
        await adopt(policy);
        expect(configured()).toBe(1);
      },
      async (verifyBoot) => {
        expect(verifyBoot).toBeDefined();
        await verifyResidentEgressPolicy(udid, policy ?? "passthrough");
      },
      boot,
    );
    expect((await checkResidentEgress(udid)).resident.boot).toEqual(boot);
    if (!policy) expect(readFileSync(page)).toEqual(before);
  },
);

test("plain adoption cannot relax an automatically enrolled boot once it is blocking", async () => {
  const boot = { pid: 5678, startedAt: "1720000000:42" };
  const log = join(state.dir, "orphan-blocked");
  await withShimsAsync({ xcrun: bootShim(log, "own", boot) }, async () => {
    await startResidentEgress(udid, "passthrough", () => {}, { onlyIfShutdown: true });
  });
  await publishResidentEgressPolicy(udid, "block");
  const guard = await checkResidentEgress(udid);
  const page = guard.env.SERVE_SIM_EGRESS_POLICY_FILE;
  const before = readFileSync(page);
  await ownerFixture(
    async ({ adopt, configured }) => {
      await expect(adopt()).rejects.toThrow("session_configuration_failed");
      expect(configured()).toBe(0);
    },
    undefined,
    boot,
  );
  expect(readFileSync(page)).toEqual(before);
  await verifyResidentEgressPolicy(udid, "block");
});

test("automatic warmup skips an already running uninstrumented Simulator", async () => {
  const { requiredEgressStartup } = await import("../../egress");
  const log = join(state.dir, "orphan-already-booted");
  writeFileSync(bootFile, JSON.stringify({ pid: 1234, startedAt: "1720000000:42" }));
  await withShimsAsync({ xcrun: bootShim(log) }, async () => {
    expect(await requiredEgressStartup(udid, undefined, () => {}, { defaultWarmup: true })).toBe(
      null,
    );
  });
  expect(readLaunchState(udid)).toBeNull();
  expect(
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).args),
  ).toEqual([["simctl", "list", "devices", "-j"]]);
});

test("automatic warmup leaves a stopped Simulator with an unavailable runtime unenrolled", async () => {
  const { requiredEgressStartup } = await import("../../egress");
  const log = join(state.dir, "orphan-unavailable-runtime");
  await withShimsAsync(
    { xcrun: bootShim(log, "own", undefined, { isAvailable: false }) },
    async () => {
      expect(
        await requiredEgressStartup(udid, undefined, () => {}, { defaultWarmup: true }),
      ).toBeNull();
    },
  );
  expect(readLaunchState(udid)).toBeNull();
  expect(readdirSync(state.dir).filter((file) => file.startsWith("egress-"))).toEqual([]);
  expect(
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).args),
  ).toEqual([["simctl", "list", "devices", "-j"]]);

  await withShimsAsync(
    { xcrun: bootShim(log, "own", undefined, { isAvailable: true }) },
    async () => {
      const boot = await requiredEgressStartup(udid, undefined, () => {}, { defaultWarmup: true });
      expect(boot).toEqual({ pid: 5678, startedAt: "1720000000:42" });
    },
  );
});

test.each(["watchOS", "visionOS"])(
  "automatic warmup skips a stopped %s Simulator",
  async (platform) => {
    const { requiredEgressStartup } = await import("../../egress");
    const log = join(state.dir, "orphan-non-ios-runtime");
    await withShimsAsync(
      {
        xcrun: bootShim(log, "own", undefined, {
          runtime: `com.apple.CoreSimulator.SimRuntime.${platform}-26-4`,
        }),
      },
      async () => {
        expect(
          await requiredEgressStartup(udid, undefined, () => {}, { defaultWarmup: true }),
        ).toBeNull();
      },
    );
    expect(readLaunchState(udid)).toBeNull();
    expect(
      readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).args),
    ).toEqual([["simctl", "list", "devices", "-j"]]);
  },
);

test("a stale Shutdown listing cannot turn a live enrollment into an automatic warmup", async () => {
  const { requiredEgressStartup } = await import("../../egress");
  const log = join(state.dir, "orphan-stale-shutdown");
  await withShimsAsync({ xcrun: bootShim(join(state.dir, "orphan-existing-boot")) }, async () => {
    await startResidentEgress(udid, "block", () => {});
  });
  const guard = await checkResidentEgress(udid);
  const page = guard.env.SERVE_SIM_EGRESS_POLICY_FILE;
  const before = readFileSync(page);
  await withShimsAsync(
    { xcrun: bootShim(log, "own", undefined, { state: "Shutdown" }) },
    async () => {
      await expect(
        requiredEgressStartup(udid, undefined, () => {}, { defaultWarmup: true }),
      ).rejects.toThrow("requires an explicit");
    },
  );
  expect(readFileSync(page)).toEqual(before);
  await verifyResidentEgressPolicy(udid, "block");
});

for (const policy of ["block", "passthrough"] as const) {
  test(`private ${policy} adoption publishes and self-checks before configuration`, async () => {
    await prepareResidentEgress(udid, "passthrough");
    writeFileSync(bootFile, JSON.stringify({ pid: 1234, startedAt: "1720000000:42" }));
    await bootFixture();
    const cap = readLaunchState(udid)!.capabilities.egressGuard!;
    const page = cap.env!.SERVE_SIM_EGRESS_POLICY_FILE!;
    const configBefore = readFileSync(config.capabilityConfigPath(udid));
    await ownerFixture(async ({ adopt, configured, ownerFile, raw }) => {
      await expect(adopt()).rejects.toThrow("explicit");
      expect(await raw()).toEqual({ ok: false, error: "session_configuration_failed" });
      expect(existsSync(ownerFile)).toBe(true);
      await adopt(policy);
      expect(configured()).toBe(1);
      expect(existsSync(ownerFile)).toBe(false);
      await expect(adopt(policy)).rejects.toThrow();
    });
    expect(Number(readFileSync(page).readBigUInt64LE(8) & 3n)).toBe(policy === "block" ? 2 : 1);
    expect(readFileSync(config.capabilityConfigPath(udid))).toEqual(configBefore);
  });
}

test("a changed native boot rejects private adoption before consuming authority", async () => {
  await prepareResidentEgress(udid, "passthrough");
  const boot = { pid: 1234, startedAt: "1720000000:42" };
  writeFileSync(bootFile, JSON.stringify(boot));
  await bootFixture();
  await ownerFixture(async ({ adopt, configured, ownerFile }) => {
    writeFileSync(bootFile, JSON.stringify({ ...boot, startedAt: "1720000001:42" }));
    await expect(adopt("block")).rejects.toThrow("boot changed");
    expect(existsSync(ownerFile)).toBe(true);
    expect(configured()).toBe(0);
    writeFileSync(bootFile, JSON.stringify(boot));
    await adopt("block");
    expect(configured()).toBe(1);
    expect(existsSync(ownerFile)).toBe(false);
  });
});

test("a replacement during configuration consumes the claim without opening the session", async () => {
  await prepareResidentEgress(udid, "passthrough");
  const boot = { pid: 1234, startedAt: "1720000000:42" };
  writeFileSync(bootFile, JSON.stringify(boot));
  await bootFixture();
  let finished = false;
  await ownerFixture(
    async ({ raw, adopt, configured, ownerFile }) => {
      expect(await raw("block")).toEqual({ ok: false, error: "session_configuration_failed" });
      expect(configured()).toBe(1);
      expect(finished).toBe(false);
      expect(existsSync(ownerFile)).toBe(false);
      await expect(adopt("block")).rejects.toThrow();
    },
    async (verifyBoot) => {
      expect(verifyBoot).toBeDefined();
      await verifyBoot?.();
      const replacement = { ...boot, startedAt: "1720000001:42" };
      const state = readLaunchState(udid)!;
      const guard = state.capabilities.egressGuard!;
      writeLaunchState(udid, {
        ...state,
        capabilities: {
          ...state.capabilities,
          egressGuard: { ...guard, resident: { ...guard.resident!, boot: replacement } },
        },
      });
      writeFileSync(bootFile, JSON.stringify(replacement));
      expect((await checkResidentEgress(udid)).resident.boot).toEqual(replacement);
      return () => {
        finished = true;
      };
    },
  );
});

test("an ordinary uninstrumented owner rejects egress without consuming its normal claim", async () => {
  await ownerFixture(async ({ adopt, configured, ownerFile }) => {
    await expect(adopt("block")).rejects.toThrow("No compatible resident");
    expect(existsSync(ownerFile)).toBe(true);
    await adopt();
    expect(configured()).toBe(1);
    expect(existsSync(ownerFile)).toBe(false);
  });
});

test("disconnect during resident compatibility does not consume a claim or publish policy", async () => {
  await prepareResidentEgress(udid, "passthrough");
  writeFileSync(bootFile, JSON.stringify({ pid: 1234, startedAt: "1720000000:42" }));
  await bootFixture();
  const page = readLaunchState(udid)!.capabilities.egressGuard!.env!.SERVE_SIM_EGRESS_POLICY_FILE!;
  const before = readFileSync(page);
  await ownerFixture(async ({ disconnectDuringPreflight, ownerFile, configured, adopt }) => {
    await disconnectDuringPreflight();
    expect(existsSync(ownerFile)).toBe(true);
    expect(configured()).toBe(0);
    expect(readFileSync(page)).toEqual(before);
    await adopt("block");
    expect(configured()).toBe(1);
    expect(existsSync(ownerFile)).toBe(false);
  });
});

test("a foreign exclusive reservation without session PIDs prevents enrollment", async () => {
  writeLaunchState(udid, { launchArgs: [], capabilities: {}, exclusivePid: process.ppid });
  const file = join(state.dir, `launch-${udid}.json`);
  const before = readFileSync(file);
  await expect(prepareResidentEgress(udid, "passthrough")).rejects.toThrow("another session");
  expect(readFileSync(file)).toEqual(before);
  expect(readdirSync(state.dir).filter((name) => name.startsWith("egress-"))).toEqual([]);
});

test("a foreign exclusive reservation cannot change an enrolled policy page", async () => {
  await prepareResidentEgress(udid, "passthrough");
  await withShimsAsync({ xcrun: bootShim(join(state.dir, "reservation-boot")) }, () =>
    bootPreparedResidentEgress(udid),
  );
  const stateBefore = readLaunchState(udid)!;
  writeLaunchState(udid, { ...stateBefore, sessionPids: [], exclusivePid: process.ppid });
  const page = stateBefore.capabilities.egressGuard!.env!.SERVE_SIM_EGRESS_POLICY_FILE!;
  const before = readFileSync(page);
  await expect(publishResidentEgressPolicy(udid, "block")).rejects.toThrow("another session");
  expect(readFileSync(page)).toEqual(before);
});

test("this process's exclusive reservation permits its own enrollment", async () => {
  writeLaunchState(udid, { launchArgs: [], capabilities: {}, exclusivePid: process.pid });
  expect(await prepareResidentEgress(udid, "passthrough")).toBe(true);
  expect(readLaunchState(udid)!.exclusivePid).toBe(process.pid);
});

test("a confirmed dead reservation does not prevent enrollment", async () => {
  const dead = await recordedDeadBoot();
  writeLaunchState(udid, { launchArgs: [], capabilities: {}, exclusivePid: dead.pid });
  expect(await prepareResidentEgress(udid, "passthrough")).toBe(true);
});

test("unknown reservation visibility fails closed before enrollment", async () => {
  writeLaunchState(udid, { launchArgs: [], capabilities: {}, exclusivePid: process.ppid });
  const original = process.kill;
  const visibility = spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid === process.ppid) throw Object.assign(new Error("not permitted"), { code: "EPERM" });
    return original.call(process, pid, signal);
  });
  try {
    await expect(prepareResidentEgress(udid, "passthrough")).rejects.toThrow("ownership");
  } finally {
    visibility.mockRestore();
  }
  expect(readLaunchState(udid)!.capabilities).toEqual({});
});

test("malformed reservation metadata fails closed before enrollment", async () => {
  writeFileSync(
    join(state.dir, `launch-${udid}.json`),
    JSON.stringify({
      launchArgs: [],
      capabilities: {},
      exclusivePid: "unknown",
    }),
  );
  await expect(prepareResidentEgress(udid, "passthrough")).rejects.toThrow("ownership");
  expect(readdirSync(state.dir).filter((name) => name.startsWith("egress-"))).toEqual([]);
});

function bootShim(
  log: string,
  mode: "own" | "already-booted" | "replace" = "own",
  started = { pid: 5678, startedAt: "1720000000:42" },
  listing: { state?: "Shutdown"; isAvailable?: boolean; runtime?: string } = {},
) {
  return `#!/usr/bin/env node
const fs=require('fs'),args=process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({args,insert:process.env.SIMCTL_CHILD_DYLD_INSERT_LIBRARIES,config:process.env.SIMCTL_CHILD_SERVE_SIM_CAPABILITIES_CONFIG})+'\\n');
if(args[1]==='list' && args[2]==='devices' && args[3]==='-j') {
 const state = ${JSON.stringify(listing.state ?? null)} ?? (JSON.parse(fs.readFileSync(${JSON.stringify(bootFile)})) ? "Booted" : "Shutdown");
 console.log(JSON.stringify({devices:{[${JSON.stringify(listing.runtime ?? "com.apple.CoreSimulator.SimRuntime.iOS-26-4")}]:[{udid:${JSON.stringify(udid)},state,isAvailable:${JSON.stringify(listing.isAvailable)} }]}}));
} else if(args[1]==='boot') {
 if(${JSON.stringify(mode)}==='already-booted') {console.error('Unable to boot device in current state: Booted');process.exit(1);}
 fs.writeFileSync(${JSON.stringify(bootFile)},JSON.stringify(${JSON.stringify(started)}));
} else if(args[1]==='bootstatus') {
 if(args.length!==3) process.exit(99);
 if(${JSON.stringify(mode)}==='replace') fs.writeFileSync(${JSON.stringify(bootFile)},JSON.stringify({pid:5678,startedAt:'1720000001:42'}));
} else if(args[1]==='spawn' && require('path').basename(args[3])==='serve-sim-egress-check') {
 const child=require('child_process').spawnSync(args[3],args.slice(4),{stdio:'inherit'});
 process.exit(child.status ?? 99);
} else process.exit(99);
`;
}

for (const mode of ["own", "already-booted", "replace"] as const) {
  test(`strict resident boot ${mode} preserves ownership and never bootstraps from a wait`, async () => {
    await prepareResidentEgress(udid, "block");
    const log = join(state.dir, "boot-calls");
    const guard = readLaunchState(udid)!.capabilities.egressGuard!;
    const inode = lstatSync(guard.env!.SERVE_SIM_EGRESS_POLICY_FILE!).ino;
    await withShimsAsync({ xcrun: bootShim(log, mode) }, async () => {
      if (mode === "own") await bootPreparedResidentEgress(udid);
      else
        await expect(bootPreparedResidentEgress(udid)).rejects.toThrow(
          mode === "replace" ? "boot changed" : "Booted",
        );
    });
    const calls = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(calls[0].args).toEqual(["simctl", "boot", udid]);
    expect(calls[0].insert.split(":")).toEqual(
      expect.arrayContaining([
        join(dirname(guard.dylib), "libServeSimCapabilityLoader.dylib"),
        guard.dylib,
      ]),
    );
    expect(calls[0].config).toBe(config.capabilityConfigPath(udid));
    if (mode === "already-booted") expect(calls).toHaveLength(1);
    else expect(calls[1].args).toEqual(["simctl", "bootstatus", udid]);
    expect(readLaunchState(udid)!.capabilities.egressGuard!.resident!.boot).toEqual(
      mode !== "already-booted" ? { pid: 5678, startedAt: "1720000000:42" } : null,
    );
    expect(lstatSync(guard.env!.SERVE_SIM_EGRESS_POLICY_FILE!).ino).toBe(inode);
  });
}

test("a foreign boot after preparation is refused before native boot or binding", async () => {
  await prepareResidentEgress(udid, "block");
  writeFileSync(bootFile, JSON.stringify({ pid: 9000, startedAt: "1720000000:42" }));
  const log = join(state.dir, "boot-calls");
  await withShimsAsync({ xcrun: bootShim(log) }, async () => {
    await expect(bootPreparedResidentEgress(udid)).rejects.toThrow("already-booted");
  });
  expect(existsSync(log)).toBe(false);
  expect(readLaunchState(udid)!.capabilities.egressGuard!.resident!.boot).toBeNull();
});

test("cancellation after starting a resident boot retains its identity and stops readiness", async () => {
  await prepareResidentEgress(udid, "block");
  const log = join(state.dir, "boot-calls");
  let calls = 0;
  await withShimsAsync({ xcrun: bootShim(log) }, async () => {
    await expect(
      bootPreparedResidentEgress(udid, () => {
        if (++calls === 2) throw new Error("startup cancelled");
      }),
    ).rejects.toThrow("startup cancelled");
  });
  expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
  const guard = readLaunchState(udid)!.capabilities.egressGuard!;
  expect(guard.resident!.boot).toEqual({ pid: 5678, startedAt: "1720000000:42" });
  expect(existsSync(guard.env!.SERVE_SIM_EGRESS_POLICY_FILE!)).toBe(true);
});

async function bootFixture() {
  const started = JSON.parse(readFileSync(bootFile, "utf8"));
  writeFileSync(bootFile, "null");
  await withShimsAsync(
    { xcrun: bootShim(join(state.dir, "fixture-boot-calls"), "own", started) },
    () => bootPreparedResidentEgress(udid),
  );
}

async function recordedDeadBoot() {
  const child = Bun.spawn([process.execPath, "--version"], { stdout: "ignore", stderr: "ignore" });
  await child.exited;
  return { pid: child.pid, startedAt: "1720000000:42" };
}
async function retirementFixture(
  run: (old: NonNullable<ReturnType<typeof readLaunchState>>) => Promise<void>,
) {
  await prepareResidentEgress(udid, "passthrough");
  const old = readLaunchState(udid)!;
  old.capabilities.egressGuard!.resident!.boot = await recordedDeadBoot();
  writeLaunchState(udid, old);
  writeFileSync(
    join(work, "device-state.json"),
    JSON.stringify({ devices: { iOS: [{ udid, state: "Shutdown" }] } }),
  );
  await withShimsAsync(
    {
      xcrun: {
        sourceFile: fileURLToPath(new URL("./egress-retirement-simctl.cjs", import.meta.url)),
      },
    },
    () => run(old),
  );
}

test("a confirmed dead boot can be enrolled again without deleting unrelated files or inserts", async () => {
  await retirementFixture(async (old) => {
    const guard = old.capabilities.egressGuard!;
    const directory = dirname(guard.dylib);
    old.capabilities.clipboard = {
      name: "clipboard",
      dylib: "/unrelated/clipboard.dylib",
      scope: "allApps",
      loadPhase: "deferred",
      ownerPids: [],
      bundleId: null,
    };
    writeLaunchState(udid, old);
    config.commitCapabilityConfig(udid, config.renderCapabilityConfig(old));
    const sentinel = join(state.dir, "unrelated");
    writeFileSync(sentinel, "keep");
    config.writeManagedStartupDylibs(udid, [guard.dylib, "/unrelated/library.dylib"]);
    await prepareResidentEgress(udid, "block");
    const replacement = readLaunchState(udid)!.capabilities.egressGuard!;
    expect(replacement.dylib).not.toBe(guard.dylib);
    expect(readLaunchState(udid)!.capabilities.clipboard).toEqual(old.capabilities.clipboard);
    expect(replacement.resident!.warmupPolicy).toBe("block");
    expect(replacement.resident!.boot).toBeNull();
    expect(existsSync(directory)).toBe(false);
    expect(readFileSync(sentinel, "utf8")).toBe("keep");
    expect(config.managedStartupDylibs(udid)).toEqual(["/unrelated/library.dylib"]);
    expect(readFileSync(config.capabilityConfigPath(udid), "utf8")).not.toContain(guard.dylib);
  });
});

test("ordinary startup can clear a confirmed dead enrollment without preparing another one", async () => {
  const { requiredEgressStartup } = await import("../../egress");
  await retirementFixture(async (old) => {
    const guard = old.capabilities.egressGuard!;
    expect(await requiredEgressStartup(udid, undefined, () => {})).toBeNull();
    expect(existsSync(dirname(guard.dylib))).toBe(false);
    expect(readLaunchState(udid)?.capabilities.egressGuard).toBeUndefined();
    expect(readFileSync(config.capabilityConfigPath(udid), "utf8")).not.toContain(guard.dylib);
  });
});

test("an unrelated process that reused the recorded PID does not prevent reclaiming a dead boot", async () => {
  await retirementFixture(async (old) => {
    const guard = old.capabilities.egressGuard!;
    guard.resident!.boot!.pid = process.pid;
    writeLaunchState(udid, old);
    writeFileSync(
      processIdentityFile,
      JSON.stringify({ pid: process.pid, startedAt: "1720000001:42" }),
    );
    expect(await reclaimResidentEgress(udid)).toBe(true);
    expect(existsSync(dirname(guard.dylib))).toBe(false);
  });
});

for (const uncertainty of [
  "live-pid",
  "unreadable-pid",
  "pending",
  "booted-state",
  "replacement",
  "unknown-state",
  "foreign-owner",
] as const) {
  test(`uncertain boot retirement retains enrollment and assets: ${uncertainty}`, async () => {
    await retirementFixture(async (old) => {
      const guard = old.capabilities.egressGuard!;
      if (uncertainty === "live-pid" || uncertainty === "unreadable-pid")
        guard.resident!.boot!.pid = process.pid;
      if (uncertainty === "live-pid")
        writeFileSync(processIdentityFile, JSON.stringify(guard.resident!.boot));
      if (uncertainty === "pending") guard.resident!.boot = null;
      if (uncertainty === "foreign-owner") old.sessionPids = [process.ppid];
      writeLaunchState(udid, old);
      if (uncertainty === "booted-state")
        writeFileSync(
          join(work, "device-state.json"),
          JSON.stringify({ devices: { iOS: [{ udid, state: "Booted" }] } }),
        );
      if (uncertainty === "unknown-state")
        writeFileSync(join(work, "device-state.json"), JSON.stringify({ devices: {} }));
      if (uncertainty === "replacement")
        writeFileSync(bootFile, JSON.stringify({ pid: process.pid, startedAt: "1720000001:42" }));
      const metadata = readFileSync(join(state.dir, `launch-${udid}.json`));
      const configBefore = readFileSync(config.capabilityConfigPath(udid));
      const page = readFileSync(guard.env!.SERVE_SIM_EGRESS_POLICY_FILE!);
      const expected = {
        "live-pid": "Resident Simulator boot process is still alive",
        "unreadable-pid": "serve-sim-egress-boot-identity",
        pending:
          "Pending resident boot identity is uncertain; keep its assets and select a different Simulator",
        "booted-state": "Resident Simulator boot death is unconfirmed; retain its enrollment",
        replacement: "Resident Simulator boot death is unconfirmed; retain its enrollment",
        "unknown-state": "Resident Simulator boot death is unconfirmed; retain its enrollment",
        "foreign-owner": `Resident egress on ${udid} belongs to another session; stop it before changing policy.`,
      }[uncertainty];
      await expect(prepareResidentEgress(udid, "block")).rejects.toThrow(expected);
      expect(readFileSync(join(state.dir, `launch-${udid}.json`))).toEqual(metadata);
      expect(readFileSync(config.capabilityConfigPath(udid))).toEqual(configBefore);
      expect(readFileSync(guard.env!.SERVE_SIM_EGRESS_POLICY_FILE!)).toEqual(page);
    });
  });
}

test("dead-boot cleanup never recursively removes unexpected files", async () => {
  await retirementFixture(async (old) => {
    const directory = dirname(old.capabilities.egressGuard!.dylib);
    const sentinel = join(directory, "unexpected");
    writeFileSync(sentinel, "keep");
    await expect(prepareResidentEgress(udid, "block")).rejects.toThrow(
      "Could not remove retired resident assets",
    );
    expect(readFileSync(sentinel, "utf8")).toBe("keep");
    expect(readLaunchState(udid)?.capabilities.egressGuard).toBeUndefined();
  });
});

test("metadata failure restores enrollment/config/inserts before any asset deletion", async () => {
  await retirementFixture(async (old) => {
    const target = join(state.dir, `launch-${udid}.json`);
    const metadata = readFileSync(target);
    const configBefore = readFileSync(config.capabilityConfigPath(udid));
    config.writeManagedStartupDylibs(udid, [old.capabilities.egressGuard!.dylib]);
    const rename = fileSystem.renameSync;
    let failed = false;
    const injected = spyOn(fileSystem, "renameSync").mockImplementation((from, to) => {
      if (to === target && !failed) {
        failed = true;
        throw new Error("metadata fixture failure");
      }
      rename(from, to);
    });
    try {
      await expect(prepareResidentEgress(udid, "block")).rejects.toThrow(
        "metadata fixture failure",
      );
      expect(failed).toBe(true);
      expect(readFileSync(target)).toEqual(metadata);
      expect(readFileSync(config.capabilityConfigPath(udid))).toEqual(configBefore);
      expect(config.managedStartupDylibs(udid)).toEqual([old.capabilities.egressGuard!.dylib]);
      expect(existsSync(old.capabilities.egressGuard!.env!.SERVE_SIM_EGRESS_POLICY_FILE!)).toBe(
        true,
      );
    } finally {
      injected.mockRestore();
    }
  });
});

test("matching live enrollment is reused without changing its immutable policy or page", async () => {
  await prepareResidentEgress(udid, "passthrough");
  const old = readLaunchState(udid)!;
  const boot = { pid: process.pid, startedAt: "1720000000:42" };
  old.capabilities.egressGuard!.resident!.boot = boot;
  writeLaunchState(udid, old);
  writeFileSync(bootFile, JSON.stringify(boot));
  const page = old.capabilities.egressGuard!.env!.SERVE_SIM_EGRESS_POLICY_FILE!;
  const contents = readFileSync(page);
  const { requiredEgressStartup } = await import("../../egress");
  await expect(requiredEgressStartup(udid, undefined, () => {})).rejects.toThrow(
    "requires an explicit",
  );
  expect(await prepareResidentEgress(udid, "block")).toBe(false);
  expect(readLaunchState(udid)).toEqual(old);
  expect(readFileSync(page)).toEqual(contents);
});

for (const fault of [
  "directory-mode",
  "policy-path",
  "changed-artifact",
  "invalid-probe",
  "probe-error",
] as const) {
  test(`reclamation safety rejects ${fault} before any mutation`, async () => {
    await retirementFixture(async (old) => {
      const guard = old.capabilities.egressGuard!;
      const directory = dirname(guard.dylib);
      if (fault === "directory-mode") chmodSync(directory, 0o755);
      if (fault === "policy-path") {
        const alias = join(state.dir, "policy-alias");
        linkSync(guard.env!.SERVE_SIM_EGRESS_POLICY_FILE!, alias);
        guard.env!.SERVE_SIM_EGRESS_POLICY_FILE = alias;
        writeLaunchState(udid, old);
        config.commitCapabilityConfig(udid, config.renderCapabilityConfig(old));
      }
      if (fault === "changed-artifact") {
        chmodSync(guard.dylib, 0o600);
        writeFileSync(guard.dylib, "altered artifact");
      }
      if (fault === "invalid-probe") writeFileSync(bootFile, JSON.stringify({ pid: 0 }));
      if (fault === "probe-error") rmSync(bootFile);
      const metadata = readFileSync(join(state.dir, `launch-${udid}.json`));
      const configBefore = readFileSync(config.capabilityConfigPath(udid));
      const page = readFileSync(guard.env!.SERVE_SIM_EGRESS_POLICY_FILE!);
      const expected =
        fault === "directory-mode" || fault === "policy-path"
          ? "Invalid resident asset directory; retain its enrollment"
          : fault === "changed-artifact"
            ? "Resident egress artifact changed; preserve the old boot assets"
            : fault === "invalid-probe"
              ? "Invalid Simulator boot identity"
              : "Command failed:";
      await expect(prepareResidentEgress(udid, "block")).rejects.toThrow(expected);
      expect(readFileSync(join(state.dir, `launch-${udid}.json`))).toEqual(metadata);
      expect(readFileSync(config.capabilityConfigPath(udid))).toEqual(configBefore);
      expect(readFileSync(guard.env!.SERVE_SIM_EGRESS_POLICY_FILE!)).toEqual(page);
      expect(existsSync(join(directory, "policy"))).toBe(true);
    });
  });
}

import * as assets from "../capabilities/runtime/assets";
import { createHostCapabilitySession } from "../capabilities/runtime/host-session";
import { keychainCapability } from "../sim-keychain";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawn } from "child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { createClipboardSession } from "../capabilities/clipboard";
import { createCapabilityController } from "../capability-session";
import { rebootWithCapture } from "../capabilities/network-capture/reboot";
import { createCaptureRuntime } from "../capabilities/network-capture/runtime";
import {
  capabilityConfigPath,
  capabilityLoaderPath,
  devicesArmedHere,
  enableCapabilities,
  isCapabilityEnabled,
  readLaunchState,
  renderCapabilityConfig,
  releaseSessionSync,
} from "../capabilities/runtime/manager";
import { writeLaunchState } from "../capabilities/runtime/state";
import { simMiddleware } from "../middleware";
import { clipboardCapability } from "../capabilities/clipboard";
import { installShims, recordState, useTempStateDir } from "./helpers";

const UDID = `CLIPBOARD-SESSION-${process.pid}`;
const READER = "/test/libSimPasteboardReader.dylib";
const reader = {
  name: "clipboard",
  scope: "allApps" as const,
  dylib: READER,
  bundleId: null,
  ownerPids: [process.pid],
};
let state: ReturnType<typeof useTempStateDir>;
let shims: ReturnType<typeof installShims>;
let prepare: ReturnType<typeof spyOn<typeof clipboardCapability, "setEnabled">>;
let oldCalls: string | undefined;
let oldFailDevice: string | undefined;
let oldOffDevice: string | undefined;

beforeEach(() => {
  state = useTempStateDir();
  oldCalls = process.env.TEST_CLIPBOARD_CALLS;
  oldFailDevice = process.env.TEST_CLIPBOARD_FAIL_DEVICE;
  oldOffDevice = process.env.TEST_CLIPBOARD_OFF_DEVICE;
  process.env.TEST_CLIPBOARD_CALLS = join(state.dir, "calls");
  delete process.env.TEST_CLIPBOARD_FAIL_DEVICE;
  delete process.env.TEST_CLIPBOARD_OFF_DEVICE;
  shims = installShims({
    xcrun: `#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "fs";
import { dirname, join } from "path";
const args = process.argv.slice(2);
appendFileSync(process.env.TEST_CLIPBOARD_CALLS, args.join(" ") + "\\n");
if (args[2] === process.env.TEST_CLIPBOARD_FAIL_DEVICE) process.exit(1);
if (args[2] === process.env.TEST_CLIPBOARD_OFF_DEVICE) {
  console.error("Unable to perform operation because device is not booted");
  process.exit(1);
}
if (args[3] === "launchctl") {
  const file = join(dirname(process.env.TEST_CLIPBOARD_CALLS), args[2] + ".env");
  const env = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const failAfterWithdrawal = join(dirname(file), "fail-after-withdrawal");
  if (args[4] === "getenv" && args[5] === "DYLD_INSERT_LIBRARIES" && existsSync(failAfterWithdrawal)) {
    const config = readFileSync(failAfterWithdrawal, "utf8");
    if (readFileSync(config, "utf8") === "") {
      unlinkSync(failAfterWithdrawal);
      console.error("could not update launchd after withdrawal");
      process.exit(1);
    }
  }
  if (args[4] === "getenv") console.log(env[args[5]] ?? "");
  else {
    if (args[4] === "setenv") env[args[5]] = args[6];
    else if (args[4] === "unsetenv") delete env[args[5]];
    writeFileSync(file, JSON.stringify(env));
  }
}
`,
  });
  prepare = spyOn(clipboardCapability, "setEnabled").mockImplementation(async ({ enabled }) =>
    enabled ? { dylib: READER } : null,
  );
});

afterEach(() => {
  delete process.env.TEST_CLIPBOARD_FAIL_DEVICE;
  delete process.env.TEST_CLIPBOARD_OFF_DEVICE;
  for (const device of [UDID, `${UDID}-2`]) releaseSessionSync(device, process.pid, () => {});
  prepare.mockRestore();
  shims.restore();
  state.restore();
  if (oldCalls === undefined) delete process.env.TEST_CLIPBOARD_CALLS;
  else process.env.TEST_CLIPBOARD_CALLS = oldCalls;
  if (oldFailDevice === undefined) delete process.env.TEST_CLIPBOARD_FAIL_DEVICE;
  else process.env.TEST_CLIPBOARD_FAIL_DEVICE = oldFailDevice;
  if (oldOffDevice === undefined) delete process.env.TEST_CLIPBOARD_OFF_DEVICE;
  else process.env.TEST_CLIPBOARD_OFF_DEVICE = oldOffDevice;
});

describe("clipboard session", () => {
  test.each([
    "dispose",
    "reboot",
    "owner exit",
    "same loader",
    "toggle",
    "missing loader",
    "missing after reboot",
  ])("Keychain shares a live preview (%s)", async (scenario) => {
    const reboot = scenario === "reboot";
    const loader = join(state.dir, "libServeSimCapabilityLoader.dylib");
    const dylib = join(state.dir, "libSimKeychain.dylib");
    writeFileSync(loader, "");
    writeFileSync(dylib, "");
    const keychain = {
      ...reader,
      name: "keychain",
      scope: "userApps" as const,
      dylib,
      ownerPids: [process.ppid],
    };
    const original = { launchArgs: [], capabilities: { keychain }, sessionPids: [process.ppid] };
    writeLaunchState(UDID, original);
    const config = capabilityConfigPath(UDID);
    const contents = renderCapabilityConfig(original);
    writeFileSync(config, contents);
    const env = join(state.dir, UDID + ".env");
    const vars = JSON.stringify({
      SERVE_SIM_CAPABILITIES_CONFIG: config,
      DYLD_INSERT_LIBRARIES: scenario === "same loader" ? assets.capabilityLoaderPath() : loader,
    });
    writeFileSync(env, vars);
    const session = createHostCapabilitySession(keychainCapability, true, {
      preserveOtherOwners: true,
    });
    try {
      if (scenario.startsWith("missing")) {
        const missing = join(state.dir, "missing", "libServeSimCapabilityLoader.dylib");
        const before =
          scenario === "missing loader"
            ? JSON.stringify({
                SERVE_SIM_CAPABILITIES_CONFIG: config,
                DYLD_INSERT_LIBRARIES: missing,
              })
            : "{}";
        writeFileSync(env, before);
        const path = spyOn(assets, "capabilityLoaderPath").mockReturnValue(missing);
        try {
          await expect(session.prepare(UDID)).rejects.toThrow("Capability loader not built");
          expect(readFileSync(env, "utf8")).toBe(before);
          expect(readFileSync(config, "utf8")).toBe(contents);
          expect(readLaunchState(UDID)?.capabilities.keychain?.ownerPids).toEqual([process.ppid]);
        } finally {
          path.mockRestore();
        }
        return;
      }
      await session.prepare(UDID);
      if (scenario === "toggle") {
        await session.setEnabled(UDID, false);
        expect(session.allows(UDID)).toBe(false);
        expect(readLaunchState(UDID)?.capabilities.keychain?.ownerPids).toEqual([process.ppid]);
        expect(readFileSync(env, "utf8")).toBe(vars);
        await session.setEnabled(UDID, true);
        expect(session.allows(UDID)).toBe(true);
        expect(readLaunchState(UDID)?.capabilities.keychain?.ownerPids).toEqual([
          process.ppid,
          process.pid,
        ]);
      }
      if (scenario === "owner exit" || scenario === "same loader") {
        releaseSessionSync(UDID, process.ppid, () => {});
        expect(readLaunchState(UDID)?.capabilities.keychain?.ownerPids).toEqual([process.pid]);
        expect(readFileSync(env, "utf8")).toBe(vars);
        expect(readFileSync(config, "utf8")).toBe(contents);
        return;
      }
      expect(readFileSync(env, "utf8")).toBe(vars);
      expect(readFileSync(config, "utf8")).toBe(contents);
      if (reboot) {
        // Reboot clears the environment, but ownership and the original helper stay intact.
        writeFileSync(env, "{}");
        await session.initialize(UDID, true);
        expect(JSON.parse(readFileSync(env, "utf8")).SERVE_SIM_CAPABILITIES_CONFIG).toBe(config);
        expect(readLaunchState(UDID)?.capabilities.keychain?.dylib).toBe(dylib);
      }
    } finally {
      await session.dispose();
    }
    if (!reboot) expect(readFileSync(env, "utf8")).toBe(vars);
    expect(readLaunchState(UDID)?.capabilities.keychain?.ownerPids).toEqual([process.ppid]);
    expect(JSON.parse(readFileSync(env, "utf8")).SERVE_SIM_CAPABILITIES_CONFIG).toBe(config);
    expect(readFileSync(config, "utf8")).toBe(contents);
  });

  test.each([false, true])(
    "Keychain refuses a foreign warm reservation (armed=%s)",
    async (armed) => {
      const keychain = { ...reader, name: "keychain", ownerPids: [process.ppid] };
      writeLaunchState(UDID, {
        launchArgs: [],
        exclusivePid: process.ppid,
        capabilities: armed ? { keychain } : {},
      });
      const before = readLaunchState(UDID);
      const session = createHostCapabilitySession(keychainCapability, true, {
        preserveOtherOwners: true,
      });
      try {
        await expect(session.prepare(UDID)).rejects.toThrow("another session");
      } finally {
        await session.dispose();
      }
      expect(readLaunchState(UDID)).toEqual(before);
      expect(existsSync(process.env.TEST_CLIPBOARD_CALLS!)).toBe(false);
    },
  );

  test("keeps a per-device choice through the 30 s re-check until it changes again", async () => {
    let time = 0;
    const clipboard = createHostCapabilitySession(clipboardCapability, true, { now: () => time });
    await clipboard.initialize(UDID.toLowerCase());
    await clipboard.setEnabled(UDID, false);
    expect(isCapabilityEnabled(UDID, "clipboard")).toBe(false);
    expect(clipboard.allows(UDID.toLowerCase())).toBe(false);
    expect(clipboard.allows(`${UDID}-2`)).toBe(true);
    time += 30_000;
    await clipboard.initialize(UDID);
    expect(isCapabilityEnabled(UDID, "clipboard")).toBe(false);
    await clipboard.setEnabled(UDID, true);
    expect(isCapabilityEnabled(UDID, "clipboard")).toBe(true);
    await clipboard.dispose();
    expect(readLaunchState(UDID)).toBeNull();
  });

  test("disables with one launch update and rolls back if that update fails", async () => {
    const clipboard = createHostCapabilitySession(clipboardCapability);
    try {
      await clipboard.initialize(UDID);
      const config = capabilityConfigPath(UDID);
      const originalConfig = readFileSync(config, "utf8");
      const originalState = readLaunchState(UDID);
      const launchEnv = join(state.dir, `${UDID}.env`);
      const originalEnv = readFileSync(launchEnv, "utf8");
      writeFileSync(join(state.dir, "fail-after-withdrawal"), config);
      await expect(clipboard.setEnabled(UDID, false)).rejects.toThrow(
        "could not update launchd after withdrawal",
      );
      expect(clipboard.allows(UDID)).toBe(true);
      expect(readLaunchState(UDID)).toEqual(originalState);
      expect(readFileSync(config, "utf8")).toBe(originalConfig);
      expect(JSON.parse(readFileSync(launchEnv, "utf8"))).toEqual(JSON.parse(originalEnv));
      await clipboard.prepare(UDID);

      // The disable hook runs after withdrawal. A second launch update would fail here.
      prepare.mockImplementationOnce(async () => {
        process.env.TEST_CLIPBOARD_FAIL_DEVICE = UDID;
        return null;
      });
      await clipboard.setEnabled(UDID, false);
      expect(clipboard.allows(UDID)).toBe(false);
      expect(isCapabilityEnabled(UDID, "clipboard")).toBe(false);
      expect(readFileSync(config, "utf8")).toBe("");
      expect(readLaunchState(UDID)?.sessionPids).toContain(process.pid);
    } finally {
      delete process.env.TEST_CLIPBOARD_FAIL_DEVICE;
      await clipboard.dispose();
    }
  });

  test("an offline disable registers the loader for a later capture reboot", async () => {
    const clipboard = createHostCapabilitySession(clipboardCapability, true, {
      openedDevices: new Set([UDID]),
    });
    try {
      // The device has saved launch state but this process has not armed it yet.
      writeLaunchState(UDID, {
        launchArgs: [],
        capabilities: { clipboard: { ...reader, ownerPids: [] } },
      });
      expect(devicesArmedHere()).not.toContain(UDID);
      process.env.TEST_CLIPBOARD_OFF_DEVICE = UDID;
      await clipboard.setEnabled(UDID, false);
      expect(clipboard.allows(UDID)).toBe(false);
      expect(isCapabilityEnabled(UDID, "clipboard")).toBe(false);
      expect(readLaunchState(UDID)?.sessionPids).toContain(process.pid);
      expect(devicesArmedHere()).toContain(UDID);

      await rebootWithCapture(UDID, false, {
        runtime: createCaptureRuntime(),
        closeSession: async () => {},
        shutdown: async () => {},
        boot: async () => {
          delete process.env.TEST_CLIPBOARD_OFF_DEVICE;
        },
        resumeSession: async () => {},
      });
      const env = JSON.parse(readFileSync(join(state.dir, `${UDID}.env`), "utf8"));
      expect(env.DYLD_INSERT_LIBRARIES).toBe(capabilityLoaderPath());
      expect(readFileSync(capabilityConfigPath(UDID), "utf8")).toBe("");
      expect(isCapabilityEnabled(UDID, "clipboard")).toBe(false);
    } finally {
      delete process.env.TEST_CLIPBOARD_OFF_DEVICE;
      await clipboard.dispose();
    }
  });

  test("a choice made during setup applies after it", async () => {
    let proceed!: () => void;
    const blocked = new Promise<void>((resolve) => {
      proceed = resolve;
    });
    prepare.mockImplementationOnce(async () => {
      await blocked;
      return { dylib: READER };
    });
    const clipboard = createHostCapabilitySession(clipboardCapability);
    const setup = clipboard.initialize(UDID);
    const choice = clipboard.setEnabled(UDID, false);
    proceed();
    await Promise.all([setup, choice]);
    expect(isCapabilityEnabled(UDID, "clipboard")).toBe(false);
    await clipboard.dispose();
  });

  test("turning off and on again leaves a capability that another running process set up", async () => {
    const other = spawn("sleep", ["30"]);
    try {
      await enableCapabilities(UDID, null, [reader], {
        relaunch: false,
        ownerPid: other.pid!,
      });
      const clipboard = createHostCapabilitySession(clipboardCapability);
      await clipboard.initialize(UDID);
      let changes = 0;
      const capabilities = createCapabilityController({ clipboard, keychain: null }, () => {
        changes++;
      });
      await capabilities.set(UDID, "clipboard", false);
      expect(readLaunchState(UDID)?.capabilities.clipboard?.ownerPids).toEqual([other.pid!]);
      expect(isCapabilityEnabled(UDID, "clipboard")).toBe(true);
      // Still set up by the other process, but off for this server's actions, so listed as off.
      expect(capabilities.allows(UDID, "clipboard")).toBe(false);
      expect(capabilities.list(UDID)).toEqual([{ name: "clipboard", enabled: false }]);
      // No state file changed, so the controller tells config streams.
      expect(changes).toBe(1);
      await capabilities.set(UDID, "clipboard", true);
      expect(readLaunchState(UDID)?.capabilities.clipboard?.ownerPids).toEqual([
        other.pid!,
        process.pid,
      ]);
      expect(capabilities.list(UDID)).toEqual([{ name: "clipboard", enabled: true }]);
      expect(changes).toBe(2);
      await clipboard.dispose();
      expect(readLaunchState(UDID)?.capabilities.clipboard?.ownerPids).toEqual([other.pid!]);
    } finally {
      other.kill();
    }
  });

  test("a session that starts disabled does not turn on", async () => {
    const clipboard = createHostCapabilitySession(clipboardCapability, false);
    await expect(clipboard.setEnabled(UDID, true)).rejects.toThrow(
      "Restart it without --disable clipboard to turn it on.",
    );
    expect(prepare).not.toHaveBeenCalled();
    await clipboard.dispose();
  });

  test("the controller lists and switches only the sessions it manages", async () => {
    const clipboard = createHostCapabilitySession(clipboardCapability);
    const capabilities = createCapabilityController({ clipboard, keychain: null });
    await expect(capabilities.set(UDID, "clipboard", false)).rejects.toThrow(
      `This server has not opened ${UDID}.`,
    );
    await clipboard.initialize(UDID);
    await capabilities.set(UDID, "clipboard", false);
    expect(capabilities.list(UDID)).toEqual([{ name: "clipboard", enabled: false }]);
    expect(capabilities.allows(UDID, "clipboard")).toBe(false);
    expect(capabilities.allows(UDID, "keychain")).toBe(true);
    await expect(capabilities.set(UDID, "keychain", false)).rejects.toThrow(
      "This server does not manage keychain.",
    );
    await clipboard.dispose();
  });

  test("a disabled Keychain session leaves a live foreign owner alone and cleans stale state", async () => {
    const owner = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], {
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
    });
    const disabled = createHostCapabilitySession(keychainCapability, false, {
      preserveOtherOwners: true,
    });
    try {
      const definition = {
        name: "keychain",
        dylib: "/test/libSimKeychain.dylib",
        scope: "userApps" as const,
        bundleId: null,
        ownerPids: [owner.pid],
      };
      await enableCapabilities(UDID, null, [definition], { relaunch: false });
      writeLaunchState(UDID, {
        launchArgs: [],
        capabilities: { keychain: definition },
        sessionPids: [owner.pid],
      });
      const launchFile = join(state.dir, `launch-${UDID}.json`);
      const recordedOwner = readFileSync(launchFile, "utf8");
      const callLog = process.env.TEST_CLIPBOARD_CALLS!;
      const calls = readFileSync(callLog, "utf8");
      const initialization = disabled.initialize(UDID);
      await initialization;
      expect(readFileSync(callLog, "utf8")).toBe(calls);
      expect(readLaunchState(UDID)?.sessionPids).toEqual([owner.pid]);
      expect(disabled.initialize(UDID)).toBe(initialization);

      owner.stdin.end();
      expect(await owner.exited).toBe(0);
      expect(readFileSync(launchFile, "utf8")).toBe(recordedOwner);
      const refreshed = disabled.initialize(UDID);
      expect(refreshed).not.toBe(initialization);
      await refreshed;
      expect(readFileSync(capabilityConfigPath(UDID), "utf8")).toBe("");
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGTERM");
      await owner.exited;
      await disabled.dispose();
    }
  });

  test("initializes each device once, including simultaneous requests, without restarting apps", async () => {
    const clipboard = createClipboardSession();
    await Promise.all([
      clipboard.initialize(UDID),
      clipboard.initialize(UDID),
      clipboard.initialize(`${UDID}-2`),
    ]);
    await clipboard.initialize(UDID);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(isCapabilityEnabled(UDID, "clipboard")).toBe(true);
    expect(readFileSync(capabilityConfigPath(UDID), "utf8")).toBe(`all\t${READER}\t\t0\n`);
    const calls = readFileSync(process.env.TEST_CLIPBOARD_CALLS!, "utf8");
    expect(calls).not.toContain("simctl terminate");
    expect(calls).not.toContain("simctl launch");
    await clipboard.dispose();
    expect(readLaunchState(UDID)).toBeNull();
    expect(readLaunchState(`${UDID}-2`)).toBeNull();
  });

  test("uses an existing CLI reader without taking its cleanup ownership", async () => {
    await enableCapabilities(UDID, null, [reader], { relaunch: false });
    writeLaunchState(UDID, { ...readLaunchState(UDID)!, sessionPids: [process.pid] });
    prepare.mockClear();
    const clipboard = createClipboardSession();
    await clipboard.initialize(UDID);
    await clipboard.dispose();
    expect(prepare).not.toHaveBeenCalled();
    expect(isCapabilityEnabled(UDID, "clipboard")).toBe(true);
    expect(readLaunchState(UDID)?.sessionPids).toEqual([process.pid]);
  });

  test("retries failed initialization after a wait and restores launchd setup after an external device boot", async () => {
    let time = 0;
    prepare.mockRejectedValueOnce(new Error("reader could not load"));
    const clipboard = createClipboardSession(true, { now: () => time });
    await expect(clipboard.initialize(UDID)).rejects.toThrow("reader could not load");
    time += 5_000;
    await clipboard.initialize(UDID);
    writeFileSync(join(state.dir, `${UDID}.env`), "{}");
    time += 30_000;
    await clipboard.initialize(UDID);
    expect(prepare).toHaveBeenCalledTimes(3);
    expect(isCapabilityEnabled(UDID, "clipboard")).toBe(true);
    await clipboard.dispose();
  });

  test("re-checks a finished setup at most once every 30 seconds", async () => {
    let time = 0;
    const getenvCalls = () =>
      readFileSync(process.env.TEST_CLIPBOARD_CALLS!, "utf8")
        .split("\n")
        .filter((line) => line.includes("launchctl getenv")).length;
    const clipboard = createClipboardSession(true, { now: () => time });
    await clipboard.initialize(UDID);
    const afterSetup = getenvCalls();
    time += 29_999;
    await Promise.all([
      clipboard.initialize(UDID),
      clipboard.initialize(UDID),
      clipboard.initialize(UDID),
    ]);
    expect(getenvCalls()).toBe(afterSetup);

    time += 1;
    await clipboard.initialize(UDID);
    expect(getenvCalls()).toBeGreaterThan(afterSetup);
    expect(prepare).toHaveBeenCalledTimes(1);
    await clipboard.dispose();
  });

  test("waits longer after each failed setup and does not retry in between", async () => {
    let time = 0;
    prepare
      .mockRejectedValueOnce(new Error("reader could not load"))
      .mockRejectedValueOnce(new Error("reader could not load"));
    const clipboard = createClipboardSession(true, { now: () => time });
    await expect(clipboard.initialize(UDID)).rejects.toThrow("reader could not load");
    time += 4_999;
    await clipboard.initialize(UDID);
    expect(prepare).toHaveBeenCalledTimes(1);

    time += 1;
    await expect(clipboard.initialize(UDID)).rejects.toThrow("reader could not load");
    time += 9_999;
    await clipboard.initialize(UDID);
    expect(prepare).toHaveBeenCalledTimes(2);

    time += 1;
    await clipboard.initialize(UDID);
    expect(prepare).toHaveBeenCalledTimes(3);
    expect(isCapabilityEnabled(UDID, "clipboard")).toBe(true);
    await clipboard.dispose();
  });

  test("a reboot retries a failed setup without waiting", async () => {
    prepare.mockRejectedValueOnce(new Error("reader could not load"));
    const clipboard = createClipboardSession(true, { now: () => 0 });
    await expect(clipboard.initialize(UDID)).rejects.toThrow("reader could not load");
    await clipboard.initialize(UDID, true);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(isCapabilityEnabled(UDID, "clipboard")).toBe(true);
    await clipboard.dispose();
  });

  test("reinitializes if another action removed the reader", async () => {
    const clipboard = createClipboardSession();
    await clipboard.initialize(UDID);
    writeLaunchState(UDID, { launchArgs: [], capabilities: {} });
    await clipboard.initialize(UDID);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(isCapabilityEnabled(UDID, "clipboard")).toBe(true);
    await clipboard.dispose();
  });

  test("an explicit disable removes an armed reader and does not restart apps", async () => {
    await enableCapabilities(UDID, null, [reader], { relaunch: false });
    const clipboard = createClipboardSession(false);
    await clipboard.initialize(UDID);
    expect(isCapabilityEnabled(UDID, "clipboard")).toBe(false);
    expect(existsSync(capabilityConfigPath(UDID))).toBe(false);
    expect(readFileSync(process.env.TEST_CLIPBOARD_CALLS!, "utf8")).not.toContain(
      "simctl terminate",
    );
    await clipboard.dispose();
    expect(readLaunchState(UDID)).toBeNull();
  });

  test("disposal leaves another capability and its loader ownership intact", async () => {
    const clipboard = createClipboardSession();
    await clipboard.initialize(UDID);
    await enableCapabilities(
      UDID,
      null,
      [{ name: "camera", dylib: "/camera.dylib", scope: "allApps" }],
      { relaunch: false },
    );
    await clipboard.dispose();
    expect(isCapabilityEnabled(UDID, "clipboard")).toBe(false);
    expect(readLaunchState(UDID)?.capabilities.camera?.ownerPids).toEqual([process.pid]);
    expect(readFileSync(capabilityConfigPath(UDID), "utf8")).toContain("/camera.dylib");
  });

  test("disposal releases only its clipboard share and keeps its camera ownership", async () => {
    const clipboard = createClipboardSession();
    await clipboard.initialize(UDID);
    await enableCapabilities(UDID, null, [reader], { relaunch: false, ownerPid: process.ppid });
    await enableCapabilities(
      UDID,
      null,
      [{ name: "camera", dylib: "/camera.dylib", scope: "allApps" }],
      { relaunch: false },
    );
    await clipboard.dispose();
    expect(readLaunchState(UDID)?.capabilities.clipboard?.ownerPids).toEqual([process.ppid]);
    expect(readLaunchState(UDID)?.capabilities.camera?.ownerPids).toEqual([process.pid]);
    expect(readFileSync(capabilityConfigPath(UDID), "utf8")).toContain(READER);
  });

  test("disposal preserves a persistent reader joined after a reboot", async () => {
    await enableCapabilities(UDID, null, [reader], { relaunch: false, ownerPid: null });
    const clipboard = createClipboardSession();
    await clipboard.initialize(UDID, true);
    await clipboard.dispose();
    expect(readLaunchState(UDID)?.capabilities.clipboard?.ownerPids).toEqual([]);
    expect(readFileSync(capabilityConfigPath(UDID), "utf8")).toContain(READER);
  });

  test("disposal waits for pending initialization before withdrawing it", async () => {
    let proceed!: () => void;
    const blocked = new Promise<void>((resolve) => {
      proceed = resolve;
    });
    prepare.mockImplementationOnce(async () => {
      await blocked;
      return { dylib: READER };
    });
    const clipboard = createClipboardSession();
    const initialized = clipboard.initialize(UDID);
    let disposed = false;
    const disposal = clipboard.dispose().then(() => {
      disposed = true;
    });
    await Bun.sleep(10);
    expect(disposed).toBe(false);
    proceed();
    await Promise.all([initialized, disposal]);
    expect(readLaunchState(UDID)).toBeNull();
  });

  test("a reboot during pending initialization configures the new boot afterwards", async () => {
    let proceed!: () => void;
    const blocked = new Promise<void>((resolve) => {
      proceed = resolve;
    });
    const order: string[] = [];
    prepare
      .mockImplementationOnce(async () => {
        await blocked;
        order.push("before reboot");
        return { dylib: READER };
      })
      .mockImplementationOnce(async () => {
        order.push("after reboot");
        return { dylib: READER };
      });
    const clipboard = createClipboardSession();
    const pending = clipboard.initialize(UDID);
    const rebooted = clipboard.initialize(UDID, true);
    proceed();
    await Promise.all([pending, rebooted]);
    expect(order).toEqual(["before reboot", "after reboot"]);
    await clipboard.dispose();
  });

  test("an explicit disable withdraws stale config left by an exited reader owner", async () => {
    await enableCapabilities(UDID, null, [reader], { relaunch: false });
    writeLaunchState(UDID, {
      launchArgs: [],
      capabilities: { clipboard: { ...reader, ownerPids: [2_147_483_647] } },
    });
    const clipboard = createClipboardSession(false);
    await clipboard.initialize(UDID);
    expect(existsSync(capabilityConfigPath(UDID))).toBe(false);
    await clipboard.dispose();
    expect(readLaunchState(UDID)).toBeNull();
  });

  test("disposal reports a failed device and still releases the other devices", async () => {
    const clipboard = createClipboardSession();
    await clipboard.initialize(UDID);
    await clipboard.initialize(`${UDID}-2`);
    process.env.TEST_CLIPBOARD_FAIL_DEVICE = UDID;
    await expect(clipboard.dispose()).rejects.toThrow("Could not release the clipboard session");
    expect(readLaunchState(`${UDID}-2`)).toBeNull();
    expect(isCapabilityEnabled(UDID, "clipboard")).toBe(true);
    delete process.env.TEST_CLIPBOARD_FAIL_DEVICE;
    await clipboard.dispose();
    expect(readLaunchState(UDID)).toBeNull();
  });

  test("disposal clears saved ownership after the simulator has shut down", async () => {
    const clipboard = createClipboardSession();
    await clipboard.initialize(UDID);
    process.env.TEST_CLIPBOARD_OFF_DEVICE = UDID;
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      await clipboard.dispose();
      expect(readLaunchState(UDID)).toBeNull();
    } finally {
      log.mockRestore();
    }
  });
});

describe("capabilities in the preview middleware", () => {
  const apiRequest = () => new Request("http://localhost:3200/.sim/api");

  test("answers /api without waiting for the setup it starts", async () => {
    const forgetState = recordState(UDID, process.pid, 3200);
    let proceed!: () => void;
    const blocked = new Promise<void>((resolve) => {
      proceed = resolve;
    });
    prepare.mockImplementationOnce(async () => {
      await blocked;
      return { dylib: READER };
    });
    const middleware = simMiddleware({ device: UDID });
    try {
      expect((await middleware(apiRequest()))?.status).toBe(200);
      expect(isCapabilityEnabled(UDID, "clipboard")).toBe(false);
      proceed();
      for (let attempt = 0; attempt < 200 && !isCapabilityEnabled(UDID, "clipboard"); attempt++)
        await Bun.sleep(10);
      expect(isCapabilityEnabled(UDID, "clipboard")).toBe(true);
    } finally {
      proceed();
      await middleware.dispose();
      forgetState();
    }
    expect(readLaunchState(UDID)).toBeNull();
  });

  test("offers keychain controls only where this server can use them", async () => {
    const forgetState = recordState(UDID, process.pid, 3200);
    // Off at startup, and a stream helper on a device where no session set keychain up.
    for (const keychain of [false, "unmanaged"] as const) {
      const middleware = simMiddleware({ device: UDID, clipboard: "unmanaged", keychain });
      try {
        const config = await (await middleware(apiRequest()))!.json();
        expect(config.keychain).toBeUndefined();
      } finally {
        await middleware.dispose();
      }
    }
    forgetState();
  });

  test("an unmanaged middleware neither sets up nor removes the session's reader", async () => {
    await enableCapabilities(UDID, null, [reader], { relaunch: false });
    const armed = readLaunchState(UDID);
    const forgetState = recordState(UDID, process.pid, 3200);
    const callsBefore = readFileSync(process.env.TEST_CLIPBOARD_CALLS!, "utf8");
    const middleware = simMiddleware({ device: UDID, clipboard: "unmanaged" });
    try {
      expect((await middleware(apiRequest()))?.status).toBe(200);
      await Bun.sleep(50);
      await middleware.dispose();
      expect(prepare).not.toHaveBeenCalled();
      expect(readLaunchState(UDID)).toEqual(armed);
      const calls = readFileSync(process.env.TEST_CLIPBOARD_CALLS!, "utf8").slice(
        callsBefore.length,
      );
      expect(calls).not.toContain("launchctl");
    } finally {
      forgetState();
    }
  });
});

describe("clipboard release at process exit", () => {
  const env = () =>
    JSON.parse(readFileSync(join(state.dir, `${UDID}.env`), "utf8")) as Record<string, string>;

  // A host like the Hub: it sets up the reader, and its SIGINT handler ends with process.exit.
  async function runHost(beforeExit = "", { handlesSigint = true } = {}) {
    const script = `
      const { createClipboardSession } = await import(${JSON.stringify(join(import.meta.dir, "../capabilities/clipboard/index.ts"))});
      const { clipboardCapability } = await import(${JSON.stringify(join(import.meta.dir, "../capabilities/clipboard/index.ts"))});
      clipboardCapability.setEnabled = async ({ enabled }) => enabled ? { dylib: ${JSON.stringify(READER)} } : null;
      const clipboard = createClipboardSession();
      await clipboard.initialize(${JSON.stringify(UDID)});
      ${beforeExit}
      ${handlesSigint ? `process.on("SIGINT", () => process.exit(0));` : ""}
      console.log("ready");
      setInterval(() => {}, 1000);
    `;
    const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr!.on("data", (chunk) => {
      stderr += chunk;
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      },
    );
    try {
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.stdout!.once("data", () => resolve());
        void exited.then(() => reject(new Error(`host exited before it was ready: ${stderr}`)));
      });
      const armed = env();
      const started = Date.now();
      child.kill("SIGINT");
      const { code, signal } = await exited;
      return { armed, code, signal, stderr, exitMs: Date.now() - started };
    } finally {
      child.kill("SIGKILL");
    }
  }

  test("releases the setup when the host exits", async () => {
    const { armed, code } = await runHost();
    expect(code).toBe(0);
    expect(armed.DYLD_INSERT_LIBRARIES).toContain("libServeSimCapabilityLoader.dylib");
    expect(armed.SERVE_SIM_CAPABILITIES_CONFIG).toBeDefined();
    expect(env().DYLD_INSERT_LIBRARIES).toBeUndefined();
    expect(env().SERVE_SIM_CAPABILITIES_CONFIG).toBeUndefined();
    expect(existsSync(join(state.dir, `launch-${UDID}.json`))).toBe(false);
  });

  // LLP 0010: an unhandled signal ends the process without an `exit` event, so nothing is released.
  test("keeps the setup when the host dies from a signal it does not handle", async () => {
    const { armed, code, signal } = await runHost("", { handlesSigint: false });
    expect(code).toBeNull();
    expect(signal).toBe("SIGINT");
    expect(armed.DYLD_INSERT_LIBRARIES).toContain("libServeSimCapabilityLoader.dylib");
    expect(env().DYLD_INSERT_LIBRARIES).toBe(armed.DYLD_INSERT_LIBRARIES);
  });

  test("skips a device that dispose already released", async () => {
    const calls = process.env.TEST_CLIPBOARD_CALLS!;
    const { code } = await runHost(`
      await clipboard.dispose();
      require("fs").appendFileSync(${JSON.stringify(calls)}, "disposed\\n");
    `);
    expect(code).toBe(0);
    expect(readFileSync(calls, "utf8").split("disposed\n")[1]).toBe("");
  });

  test("logs and exits when its own update still holds the device lock", async () => {
    const lock = join(state.dir, `launch-${UDID}.lock`);
    const { armed, code, stderr } = await runHost(`
      require("fs").writeFileSync(${JSON.stringify(lock)}, String(process.pid));
    `).finally(() => rmSync(lock, { force: true }));
    expect(code).toBe(0);
    expect(stderr).toContain(
      `Could not release capabilities on ${UDID} at exit: an update in this process still holds ` +
        "the device lock. The loader can stay until the simulator reboots or serve-sim sets it up again.",
    );
    expect(stderr).not.toContain("Run cleanup again");
    expect(env().DYLD_INSERT_LIBRARIES).toBe(armed.DYLD_INSERT_LIBRARIES);
  });

  test("gives up on a lock that another process holds after 5 s", async () => {
    const lock = join(state.dir, `launch-${UDID}.lock`);
    const { code, stderr, exitMs } = await runHost(`
      require("fs").writeFileSync(${JSON.stringify(lock)}, String(process.ppid));
    `).finally(() => rmSync(lock, { force: true }));
    expect(code).toBe(0);
    expect(stderr).toContain(
      `Could not release capabilities on ${UDID} at exit: another process held the device lock ` +
        "for 5 s. The loader can stay until the simulator reboots or serve-sim sets it up again.",
    );
    expect(stderr).not.toContain("Retry cleanup");
    expect(stderr).not.toContain("unsetenv");
    expect(exitMs).toBeGreaterThanOrEqual(5_000);
    expect(exitMs).toBeLessThan(10_000);
  }, 20_000);
});

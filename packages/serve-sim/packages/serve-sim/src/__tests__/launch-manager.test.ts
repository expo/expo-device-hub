import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "fs";
import { spawn } from "child_process";
import { join } from "path";

import {
  type RecordedCapability,
  MAX_CONFIG_BYTES,
  clearLaunchState,
  formatCapabilityConfig,
  isCapabilityEnabled,
  listCapabilities,
  readLaunchState,
  releaseLaunchState,
  releaseSessionSync,
  releaseSession,
  stopLaunchSession,
  enableCapabilities,
  applyDefaultCapabilities,
  capabilityConfigPath,
  devicesArmedHere,
  renderCapabilityConfig,
  childLaunchEnv,
  setCapabilityEnabled,
  stopCapabilityFeed,
  armCapabilityLoader,
  capabilityLoaderPath,
  reserveDeviceSession,
  disableCapability,
} from "../capabilities/runtime/manager";
import { registerCapability, clearRegisteredCapabilities } from "../capabilities";
import { launchApp, launchAppAsync } from "../launch-app";
import { stateDir } from "../state";
import { assertDeviceOwnership } from "../capabilities/runtime/state";
import { EXIT_0_SHIM, useTempStateDir, withShimsAsync } from "./helpers";

const UDID = "LAUNCH-MANAGER-TEST-" + process.pid;

let tempState: { dir: string; restore(): void };

beforeAll(() => {
  tempState = useTempStateDir();
});

afterAll(() => {
  tempState.restore();
});

function writeRawState(contents: string): void {
  mkdirSync(stateDir(), { recursive: true });
  writeFileSync(join(stateDir(), `launch-${UDID}.json`), contents);
}

afterEach(() => {
  clearLaunchState(UDID);
  try {
    unlinkSync(capabilityConfigPath(UDID));
  } catch {}
});

describe("formatCapabilityConfig", () => {
  test("writes one tab-separated line per capability", () => {
    expect(
      formatCapabilityConfig({
        camera: {
          name: "camera",
          bundleId: "host.exp.Exponent",
          scope: "allApps",
          dylib: "/dist/simcam/libSimCameraInjector.dylib",
          ownerPids: [],
          loadDelayMs: 500,
          env: { SIMCAM_SHM_NAME: "/serve-sim-cam-1", SIMCAM_MIRROR_MODE: "on" },
        },
      }),
    ).toBe(
      "all\t/dist/simcam/libSimCameraInjector.dylib" +
        "\tSIMCAM_SHM_NAME=/serve-sim-cam-1;SIMCAM_MIRROR_MODE=on\t500\n",
    );
  });

  test("keeps every capability so enabling one never evicts another", () => {
    const config = formatCapabilityConfig({
      camera: {
        name: "camera",
        bundleId: "a",
        scope: "allApps",
        dylib: "/cam.dylib",
        ownerPids: [],
        loadDelayMs: 500,
      },
      fps: {
        name: "fps",
        bundleId: "a",
        scope: "allApps",
        dylib: "/fps.dylib",
        env: { SERVE_SIM_FPS_FILE: "/f" },
        ownerPids: [],
      },
    });
    expect(config.trim().split("\n")).toEqual([
      "all\t/cam.dylib\t\t500",
      "all\t/fps.dylib\tSERVE_SIM_FPS_FILE=/f\t0",
    ]);
  });

  test("is empty when nothing is enabled", () => {
    expect(formatCapabilityConfig({})).toBe("");
  });
});

describe("readLaunchState", () => {
  test("returns null when nothing was recorded", () => {
    expect(readLaunchState(UDID)).toBeNull();
  });

  test("reads the bundle, its arguments and its capabilities", () => {
    writeRawState(
      JSON.stringify({
        bundleId: "host.exp.Exponent",
        launchArgs: ["-EXDevMenuIsOnboardingFinished", "1"],
        capabilities: {
          "host.exp.Exponent:camera": {
            name: "camera",
            bundleId: "host.exp.Exponent",
            scope: "allApps",
            dylib: "/cam.dylib",
            ownerPids: [],
          },
        },
      }),
    );
    const state = readLaunchState(UDID);
    expect(state?.bundleId).toBe("host.exp.Exponent");
    expect(state?.launchArgs).toEqual(["-EXDevMenuIsOnboardingFinished", "1"]);
    expect(Object.keys(state?.capabilities ?? {})).toEqual(["host.exp.Exponent:camera"]);
  });

  test("defaults the arguments and capabilities when they are absent", () => {
    writeRawState(JSON.stringify({ bundleId: "host.exp.Exponent" }));
    expect(readLaunchState(UDID)).toEqual({
      bundleId: "host.exp.Exponent",
      launchArgs: [],
      capabilities: {},
    });
  });

  test("returns null for a file that is not JSON", () => {
    writeRawState("not json");
    expect(readLaunchState(UDID)).toBeNull();
  });
});

describe("config size limit", () => {
  const huge: Record<string, RecordedCapability> = {
    huge: {
      name: "huge",
      bundleId: "a",
      scope: "allApps",
      dylib: "/huge.dylib",
      ownerPids: [],
      env: { BIG: "x".repeat(70_000) },
    },
  };

  test("a capability set that would not fit is refused", () => {
    expect(() => renderCapabilityConfig({ launchArgs: [], capabilities: huge })).toThrow(
      "The capability loader would load nothing",
    );
  });

  test("a capability set that fits is rendered", () => {
    expect(
      renderCapabilityConfig({
        launchArgs: [],
        capabilities: {
          small: {
            name: "small",
            bundleId: "a",
            scope: "allApps",
            dylib: "/small.dylib",
            ownerPids: [],
          },
        },
      }),
    ).toBe("all\t/small.dylib\t\t0\n");
  });

  test("refuses a config the capability loader could not read", () => {
    const source = readFileSync(
      join(import.meta.dir, "../../Sources/ServeSimCapabilityLoader/serve-sim-capability-loader.c"),
      "utf-8",
    );
    const compiled = source.match(/#define MAX_CONFIG_BYTES \((\d+) \* (\d+)\)/);
    expect(compiled).not.toBeNull();
    expect(Number(compiled![1]) * Number(compiled![2])).toBe(MAX_CONFIG_BYTES);
  });
});

describe("config field separators", () => {
  test("a value carrying a separator is refused", () => {
    for (const value of ["a\tb", "a\nb", "a;b"]) {
      expect(() =>
        formatCapabilityConfig({
          x: {
            name: "x",
            bundleId: "a",
            scope: "allApps",
            dylib: "/x.dylib",
            env: { K: value },
            ownerPids: [],
          },
        }),
      ).toThrow("separates fields");
    }
  });

  test("a name carrying the pair separator is refused", () => {
    expect(() =>
      formatCapabilityConfig({
        x: {
          name: "x",
          bundleId: "a",
          scope: "allApps",
          dylib: "/x.dylib",
          env: { "K=V": "1" },
          ownerPids: [],
        },
      }),
    ).toThrow('contains "="');
  });
});

describe("querying what is enabled", () => {
  test("reports the capabilities recorded for the device", () => {
    writeRawState(
      JSON.stringify({
        bundleId: "host.exp.Exponent",
        launchArgs: [],
        capabilities: {
          camera: {
            name: "camera",
            bundleId: "host.exp.Exponent",
            scope: "allApps",
            dylib: "/cam.dylib",
            ownerPids: [],
          },
          capture: {
            name: "capture",
            bundleId: null,
            scope: "userApps",
            dylib: "/cap.dylib",
            ownerPids: [],
          },
        },
      }),
    );
    expect(isCapabilityEnabled(UDID, "camera")).toBe(true);
    expect(isCapabilityEnabled(UDID, "clipboard")).toBe(false);
    expect(listCapabilities(UDID)).toEqual(["camera", "capture"]);
  });

  test("reports nothing for a device with no recorded state", () => {
    expect(isCapabilityEnabled(UDID, "camera")).toBe(false);
    expect(listCapabilities(UDID)).toEqual([]);
  });
});

describe("capability scopes", () => {
  test("each scope writes the token the capability loader matches on", () => {
    const config = formatCapabilityConfig({
      clipboard: {
        name: "clipboard",
        bundleId: null,
        scope: "allApps",
        dylib: "/reader.dylib",
        ownerPids: [],
      },
      capture: {
        name: "capture",
        bundleId: null,
        scope: "userApps",
        dylib: "/cap.dylib",
        ownerPids: [],
        loadDelayMs: 250,
      },
    });
    expect(config.split("\n").filter(Boolean)).toEqual([
      "all\t/reader.dylib\t\t0",
      "user\t/cap.dylib\t\t250",
    ]);
  });

  test("a record with an unreadable scope is dropped", () => {
    writeRawState(
      JSON.stringify({
        launchArgs: [],
        capabilities: {
          camera: {
            name: "camera",
            bundleId: null,
            scope: "everything",
            dylib: "/cam.dylib",
            ownerPids: [],
          },
        },
      }),
    );
    expect(listCapabilities(UDID)).toEqual([]);
  });
});

describe("state without a launched app", () => {
  test("is readable, so capabilities can exist before anything is launched", () => {
    writeRawState(JSON.stringify({ launchArgs: [], capabilities: {} }));
    expect(readLaunchState(UDID)).toEqual({ launchArgs: [], capabilities: {} });
  });
});

describe("releaseLaunchState", () => {
  test("releases only the exiting session's loader ABI", () => {
    writeRawState(
      JSON.stringify({
        sessionPids: [process.pid, process.ppid],
        sessionLoaderAbis: { [process.pid]: 1, [process.ppid]: 1 },
        launchArgs: [],
        capabilities: {},
      }),
    );
    expect(releaseLaunchState(UDID, process.pid)).toBe(true);
    expect(readLaunchState(UDID)?.sessionLoaderAbis).toEqual({ [process.ppid]: 1 });
  });
  const record = (ownerPid: number | null) => ({
    name: "probe",
    bundleId: "a",
    scope: "allApps",
    dylib: "/probe.dylib",
    ownerPids: ownerPid === null ? [] : [ownerPid],
  });

  test("keeps a record another live session owns", () => {
    writeRawState(
      JSON.stringify({
        launchArgs: [],
        capabilities: {
          probe: record(process.pid),
          other: { ...record(process.ppid), name: "other" },
        },
      }),
    );

    expect(releaseLaunchState(UDID, process.pid)).toBe(true);
    expect(listCapabilities(UDID)).toEqual(["other"]);
  });

  test("a shared capability is released only when its last owner goes", () => {
    const shared = {
      name: "camera",
      bundleId: "a",
      scope: "allApps",
      dylib: "/camera.dylib",
      ownerPids: [process.pid, process.ppid],
    };
    writeRawState(JSON.stringify({ launchArgs: [], capabilities: { camera: shared } }));

    const firstReleased: string[] = [];
    releaseSessionSync(UDID, process.pid, (capability) => firstReleased.push(capability.name));
    expect(firstReleased).toEqual([]);
    expect(listCapabilities(UDID)).toEqual(["camera"]);

    const lastReleased: string[] = [];
    releaseSessionSync(UDID, process.ppid, (capability) => lastReleased.push(capability.name));
    expect(lastReleased).toEqual(["camera"]);
    expect(readLaunchState(UDID)).toBeNull();
  });

  test("reports nothing left when only our records were there", () => {
    writeRawState(JSON.stringify({ launchArgs: [], capabilities: { probe: record(process.pid) } }));

    expect(releaseLaunchState(UDID, process.pid)).toBe(false);
    expect(readLaunchState(UDID)).toBeNull();
  });

  test("keeps a record no session owns, so a one-shot command survives", () => {
    writeRawState(JSON.stringify({ launchArgs: [], capabilities: { probe: record(null) } }));

    expect(releaseLaunchState(UDID, process.pid)).toBe(true);
    expect(listCapabilities(UDID)).toEqual(["probe"]);
  });

  test("drops a record whose owner died without disarming", () => {
    const dead = 999_999;
    writeRawState(JSON.stringify({ launchArgs: [], capabilities: { probe: record(dead) } }));

    expect(listCapabilities(UDID)).toEqual([]);
  });
});

describe("session cleanup", () => {
  test("keeps another armed session even with no capabilities", () => {
    writeRawState(
      JSON.stringify({
        launchArgs: [],
        capabilities: {},
        sessionPids: [process.pid, process.ppid],
      }),
    );
    expect(releaseLaunchState(UDID, process.pid)).toBe(true);
    expect(readLaunchState(UDID)?.sessionPids).toEqual([process.ppid]);
    expect(listCapabilities(UDID)).toEqual([]);
  });

  test("releases only our host resources and preserves persistent capabilities", () => {
    const capability = (name: string, ownerPid: number | null) => ({
      name,
      ownerPids: ownerPid === null ? [] : [ownerPid],
      bundleId: null,
      scope: "allApps",
      dylib: "/probe.dylib",
    });
    writeRawState(
      JSON.stringify({
        launchArgs: [],
        sessionPids: [process.pid, process.ppid],
        capabilities: {
          ours: capability("ours", process.pid),
          theirs: capability("theirs", process.ppid),
          persistent: capability("persistent", null),
        },
      }),
    );
    const released: string[] = [];
    releaseSessionSync(UDID, process.pid, (record) => released.push(record.name));
    expect(released).toEqual(["ours"]);
    expect(listCapabilities(UDID)).toEqual(["persistent", "theirs"]);
  });

  test("does not deadlock exit cleanup against its own active update", () => {
    const lock = join(stateDir(), `launch-${UDID}.lock`);
    writeRawState(JSON.stringify({ launchArgs: [], capabilities: {} }));
    writeFileSync(lock, String(process.pid));
    try {
      expect(() => releaseLaunchState(UDID, process.pid)).toThrow("while this process is updating");
      expect(readLaunchState(UDID)).not.toBeNull();
    } finally {
      unlinkSync(lock);
    }
  });

  test("waits for a concurrent update before deciding what to release", async () => {
    const lock = join(stateDir(), `launch-${UDID}.lock`);
    const target = join(stateDir(), `launch-${UDID}.json`);
    const ready = join(stateDir(), "cleanup-lock-ready");
    writeRawState(
      JSON.stringify({
        launchArgs: [],
        capabilities: {
          sentinel: { name: "sentinel", scope: "allApps", dylib: "/probe.dylib", ownerPids: [] },
        },
      }),
    );
    const script = `
      const fs = require("fs");
      fs.writeFileSync(${JSON.stringify(lock)}, String(process.pid), { flag: "wx" });
      fs.writeFileSync(${JSON.stringify(ready)}, "ready");
      setTimeout(() => {
        fs.writeFileSync(${JSON.stringify(target)}, JSON.stringify({
          launchArgs: [], capabilities: { camera: {
            name: "camera", scope: "allApps", dylib: "/camera.dylib", ownerPids: [],
          } },
        }));
        fs.unlinkSync(${JSON.stringify(lock)});
      }, 300);
    `;
    const child = spawn(process.execPath, ["-e", script], { stdio: "ignore" });
    const exited = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) =>
        code === 0 ? resolve() : reject(new Error(`writer exited ${code}`)),
      );
    });
    const deadline = Date.now() + 3000;
    while (!existsSync(ready) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    try {
      expect(existsSync(ready)).toBe(true);
      releaseSessionSync(UDID, process.pid, () => {});
      expect(listCapabilities(UDID)).toEqual(["camera"]);
      await exited;
    } finally {
      child.kill();
    }
  });
});

describe("graceful launch shutdown", () => {
  test("awaits an active launch transaction before releasing its capabilities", async () => {
    writeRawState(
      JSON.stringify({ launchArgs: [], capabilities: {}, sessionPids: [process.ppid] }),
    );
    await withShimsAsync({ xcrun: "#!/bin/sh\nsleep 0.15\nexit 0\n" }, async () => {
      const released: string[] = [];
      const update = enableCapabilities(
        UDID,
        null,
        [
          {
            name: "camera",
            scope: "allApps",
            dylib: "/camera.dylib",
          },
        ],
        { relaunch: false },
      );
      const shutdown = releaseSession(UDID, process.pid, (record) => released.push(record.name));
      await Promise.all([update, shutdown]);
      expect(released).toEqual(["camera"]);
      expect(listCapabilities(UDID)).toEqual([]);
      expect(readLaunchState(UDID)?.sessionPids).toEqual([process.ppid]);
    });
  });

  test("--kill waits for owner cleanup and preserves another live session", async () => {
    const marker = join(stateDir(), "owner-cleaned");
    const manager = join(import.meta.dir, "../capabilities/runtime/manager.ts");
    const child = spawn(
      process.execPath,
      [
        "-e",
        `
      const { releaseSessionSync } = await import(${JSON.stringify(manager)});
      const fs = require("fs");
      process.on("SIGTERM", () => setTimeout(() => {
        releaseSessionSync(${JSON.stringify(UDID)}, process.pid, (record) => {
          fs.writeFileSync(${JSON.stringify(marker)}, record.name);
        });
        process.exit(0);
      }, 100));
      setInterval(() => {}, 1000);
      console.log("ready");
    `,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    try {
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.stdout?.once("data", () => resolve());
      });
      writeRawState(
        JSON.stringify({
          launchArgs: [],
          sessionPids: [child.pid, process.pid],
          capabilities: {
            camera: {
              name: "camera",
              scope: "allApps",
              dylib: "/camera.dylib",
              ownerPids: [child.pid],
            },
          },
        }),
      );
      const fallback: string[] = [];
      await stopLaunchSession(UDID, child.pid!, (record) => fallback.push(record.name));
      expect(readFileSync(marker, "utf-8")).toBe("camera");
      expect(fallback).toEqual([]);
      expect(readLaunchState(UDID)?.sessionPids).toEqual([process.pid]);
    } finally {
      child.kill("SIGKILL");
    }
  });

  test("--kill releases a dead owner's resources without removing persistent ones", async () => {
    const dead = 999_999;
    writeRawState(
      JSON.stringify({
        launchArgs: [],
        sessionPids: [process.pid],
        capabilities: {
          camera: { name: "camera", scope: "allApps", dylib: "/camera.dylib", ownerPids: [dead] },
          probe: { name: "probe", scope: "allApps", dylib: "/probe.dylib", ownerPids: [] },
        },
      }),
    );
    const released: string[] = [];
    await stopLaunchSession(UDID, dead, (record) => released.push(record.name));
    expect(released).toEqual(["camera"]);
    expect(listCapabilities(UDID)).toEqual(["probe"]);
    expect(readLaunchState(UDID)?.sessionPids).toEqual([process.pid]);
  });

  test("rejects releaseSession when launchctl removal fails on a booted simulator", async () => {
    await withShimsAsync({ xcrun: "#!/bin/sh\nexit 0\n" }, async () => {
      await enableCapabilities(
        UDID,
        null,
        [{ name: "camera", scope: "allApps", dylib: "/camera.dylib" }],
        { relaunch: false },
      );
      await armCapabilityLoader(UDID);
    });
    expect(devicesArmedHere()).toContain(UDID);
    const simctlLog = join(stateDir(), "release-fail-calls");
    const quotedLog = "'" + simctlLog.replaceAll("'", "'\\''") + "'";
    await withShimsAsync(
      {
        xcrun: `#!/bin/sh
printf '%s\\n' "$*" >> ${quotedLog}
case "$*" in
  *unsetenv*DYLD_INSERT_LIBRARIES*) exit 1 ;;
esac
exit 0
`,
      },
      async () => {
        await expect(releaseSession(UDID, process.pid, () => {})).rejects.toThrow();
      },
    );
    expect(devicesArmedHere()).toContain(UDID);
    expect(readFileSync(simctlLog, "utf8")).toContain("launchctl unsetenv DYLD_INSERT_LIBRARIES");
  });

  test("rejects releaseSession when unsetting SERVE_SIM_CAPABILITIES_CONFIG fails even if insert removal succeeds", async () => {
    await withShimsAsync({ xcrun: "#!/bin/sh\nexit 0\n" }, async () => {
      await enableCapabilities(
        UDID,
        null,
        [{ name: "camera", scope: "allApps", dylib: "/camera.dylib" }],
        { relaunch: false },
      );
      await armCapabilityLoader(UDID);
    });
    const simctlLog = join(stateDir(), "release-config-fail-calls");
    const quotedLog = "'" + simctlLog.replaceAll("'", "'\\''") + "'";
    await withShimsAsync(
      {
        xcrun: `#!/bin/sh
printf '%s\\n' "$*" >> ${quotedLog}
case "$*" in
  *unsetenv*SERVE_SIM_CAPABILITIES_CONFIG*) exit 1 ;;
esac
exit 0
`,
      },
      async () => {
        await expect(releaseSession(UDID, process.pid, () => {})).rejects.toThrow();
      },
    );
    expect(devicesArmedHere()).toContain(UDID);
    expect(readFileSync(simctlLog, "utf8")).toContain("launchctl unsetenv DYLD_INSERT_LIBRARIES");
  });

  test("resolves releaseSession and clears local files when the simulator is already shut down", async () => {
    await withShimsAsync({ xcrun: "#!/bin/sh\nexit 0\n" }, async () => {
      await enableCapabilities(
        UDID,
        null,
        [{ name: "camera", scope: "allApps", dylib: "/camera.dylib" }],
        { relaunch: false },
      );
      await armCapabilityLoader(UDID);
    });
    await withShimsAsync(
      {
        xcrun: `#!/bin/sh
echo "Unable to perform operation because device is not booted" >&2
exit 1
`,
      },
      async () => {
        await releaseSession(UDID, process.pid, () => {});
      },
    );
    expect(devicesArmedHere()).not.toContain(UDID);
    expect(existsSync(capabilityConfigPath(UDID))).toBe(false);
  });
});

describe("disabling the last capability", () => {
  async function disableAfterOneShotEnable(withSession: boolean): Promise<string[]> {
    const log = join(stateDir(), `simctl-disable-calls-${withSession}`);
    const quotedLog = "'" + log.replaceAll("'", "'\\''") + "'";
    clearRegisteredCapabilities();
    registerCapability({
      name: "camera",
      defaultEnabled: false,
      scope: "allApps",
      async setEnabled() {
        return { dylib: "/camera.dylib" };
      },
    });
    try {
      await withShimsAsync(
        { xcrun: `#!/bin/sh\nprintf '%s\\n' "$*" >> ${quotedLog}\nexit 0\n` },
        async () => {
          if (withSession) await armCapabilityLoader(UDID);
          await setCapabilityEnabled(UDID, "camera", {
            enabled: true,
            ownerPid: null,
            relaunch: false,
          });
          writeFileSync(log, "");
          await setCapabilityEnabled(UDID, "camera", { enabled: false, relaunch: false });
        },
      );
      return readFileSync(log, "utf-8").split("\n");
    } finally {
      clearRegisteredCapabilities();
    }
  }

  test("takes the loader out when no session holds it", async () => {
    const calls = await disableAfterOneShotEnable(false);
    expect(calls).toContain(`simctl spawn ${UDID} launchctl unsetenv DYLD_INSERT_LIBRARIES`);
    expect(readLaunchState(UDID)).toBeNull();
  });

  test("a disable that changes nothing keeps the launched app's record", async () => {
    const log = join(stateDir(), "simctl-noop-disable-calls");
    const quotedLog = "'" + log.replaceAll("'", "'\\''") + "'";
    writeRawState(
      JSON.stringify({ bundleId: "com.example.app", launchArgs: ["-Flag", "1"], capabilities: {} }),
    );
    writeFileSync(log, "");
    await withShimsAsync(
      { xcrun: `#!/bin/sh\nprintf '%s\\n' "$*" >> ${quotedLog}\nexit 0\n` },
      () => disableCapability(UDID, null, "clipboard", { relaunch: false }),
    );
    expect(readFileSync(log, "utf-8")).toBe("");
    const state = readLaunchState(UDID);
    expect(state?.bundleId).toBe("com.example.app");
    expect(state?.launchArgs).toEqual(["-Flag", "1"]);
  });

  test("a dead owner's armed config is still taken out", async () => {
    const log = join(stateDir(), "simctl-dead-owner-disable-calls");
    const quotedLog = "'" + log.replaceAll("'", "'\\''") + "'";
    writeRawState(
      JSON.stringify({
        launchArgs: [],
        capabilities: {
          camera: {
            name: "camera",
            bundleId: null,
            scope: "allApps",
            dylib: "/camera.dylib",
            ownerPids: [999_999],
          },
        },
      }),
    );
    writeFileSync(capabilityConfigPath(UDID), "stale\n");
    writeFileSync(log, "");
    await withShimsAsync(
      { xcrun: `#!/bin/sh\nprintf '%s\\n' "$*" >> ${quotedLog}\nexit 0\n` },
      () => disableCapability(UDID, null, "camera", { relaunch: false }),
    );
    expect(readFileSync(log, "utf-8").split("\n")).toContain(
      `simctl spawn ${UDID} launchctl unsetenv DYLD_INSERT_LIBRARIES`,
    );
    expect(existsSync(capabilityConfigPath(UDID))).toBe(false);
    expect(readLaunchState(UDID)).toBeNull();
  });

  test("leaves the loader to a live session", async () => {
    const calls = await disableAfterOneShotEnable(true);
    expect(calls).not.toContain(`simctl spawn ${UDID} launchctl unsetenv DYLD_INSERT_LIBRARIES`);
    expect(readLaunchState(UDID)?.sessionPids).toEqual([process.pid]);
    expect(listCapabilities(UDID)).toEqual([]);
  });
});

describe("stopping a capability feed", () => {
  async function stopAfterEnable(sessionOwned: boolean) {
    const log = join(stateDir(), `simctl-feed-calls-${sessionOwned}`);
    const quotedLog = "'" + log.replaceAll("'", "'\\''") + "'";
    const stops: boolean[] = [];
    const definition = {
      name: "camera",
      defaultEnabled: false,
      scope: "allApps" as const,
      async setEnabled({ enabled }: { enabled: boolean }) {
        if (!enabled) stops.push(enabled);
        return enabled ? { dylib: "/camera.dylib" } : null;
      },
    };
    clearRegisteredCapabilities();
    registerCapability(definition);
    try {
      let kept = false;
      await withShimsAsync(
        { xcrun: `#!/bin/sh\nprintf '%s\\n' "$*" >> ${quotedLog}\nexit 0\n` },
        async () => {
          await armCapabilityLoader(UDID);
          if (sessionOwned) {
            await setCapabilityEnabled(UDID, "camera", { enabled: true, relaunch: false });
          }
          // The preview's Enable is a one-shot command.
          await setCapabilityEnabled(UDID, "camera", {
            enabled: true,
            ownerPid: null,
            relaunch: false,
          });
          kept = await stopCapabilityFeed(UDID, definition);
        },
      );
      return { kept, stops };
    } finally {
      clearRegisteredCapabilities();
    }
  }

  test("keeps a session's capability loaded in apps and stops only its host resources", async () => {
    const { kept, stops } = await stopAfterEnable(true);
    expect(kept).toBe(true);
    expect(stops).toEqual([false]);
    expect(listCapabilities(UDID)).toEqual(["camera"]);
    expect(readLaunchState(UDID)?.capabilities.camera?.ownerPids).toEqual([process.pid]);
  });

  test("disables a capability no session owns", async () => {
    const { kept, stops } = await stopAfterEnable(false);
    expect(kept).toBe(false);
    expect(stops).toEqual([false]);
    expect(listCapabilities(UDID)).toEqual([]);
  });

  test("stops a standalone feed after the insert is removed even if unsetting the config failed", async () => {
    let stopped = false;
    await withShimsAsync(
      {
        xcrun: `#!/bin/sh
if [ "$5" = unsetenv ] && [ "$6" = SERVE_SIM_CAPABILITIES_CONFIG ]; then exit 1; fi
exit 0
`,
      },
      async () => {
        await enableCapabilities(
          UDID,
          null,
          [{ name: "camera", scope: "allApps", dylib: "/camera.dylib" }],
          { ownerPid: null, relaunch: false },
        );
        await stopCapabilityFeed(UDID, {
          name: "camera",
          defaultEnabled: false,
          scope: "allApps",
          async setEnabled({ enabled }) {
            stopped = !enabled;
            return null;
          },
        });
      },
    );
    expect(stopped).toBe(true);
    expect(readLaunchState(UDID)).toBeNull();
    expect(existsSync(capabilityConfigPath(UDID))).toBe(false);
  });
});

describe("startup capability loading", () => {
  test("defaults do not restart a remembered app and explicit launch starts once", async () => {
    const log = join(stateDir(), "simctl-startup-calls");
    const quotedLog = "'" + log.replaceAll("'", "'\\''") + "'";
    clearRegisteredCapabilities();
    registerCapability({
      name: "camera",
      defaultEnabled: false,
      scope: "allApps",
      async setEnabled() {
        return { dylib: "/camera.dylib" };
      },
    });
    try {
      await withShimsAsync(
        { xcrun: `#!/bin/sh\nprintf '%s\\n' "$*" >> ${quotedLog}\nexit 0\n` },
        async () => {
          writeRawState(
            JSON.stringify({ bundleId: "remembered.app", launchArgs: [], capabilities: {} }),
          );
          await applyDefaultCapabilities(UDID, null, { enable: ["camera"] });
          const calls = () => readFileSync(log, "utf-8").split("\n");
          expect(calls().filter((line) => /^simctl (launch|terminate) /.test(line))).toEqual([]);
          await launchAppAsync(UDID, {
            bundleId: "explicit.app",
            launchArgs: [],
            capabilities: { enable: ["camera"] },
          });
          expect(calls().filter((line) => line.startsWith("simctl launch "))).toEqual([
            `simctl launch ${UDID} explicit.app`,
          ]);
          expect(calls().filter((line) => line.startsWith("simctl terminate "))).toEqual([
            `simctl terminate ${UDID} explicit.app`,
          ]);
        },
      );
    } finally {
      clearRegisteredCapabilities();
    }
  });

  test("publishes a capability before launching so the app cannot start without it", async () => {
    const log = join(stateDir(), "simctl-order-calls");
    const quotedLog = "'" + log.replaceAll("'", "'\\''") + "'";
    const quotedConfig = "'" + capabilityConfigPath(UDID).replaceAll("'", "'\\''") + "'";
    clearRegisteredCapabilities();
    registerCapability({
      name: "camera",
      defaultEnabled: false,
      scope: "allApps",
      async setEnabled() {
        return { dylib: "/camera.dylib" };
      },
    });
    try {
      await withShimsAsync(
        {
          xcrun: `#!/bin/sh
printf '%s\\n' "$*" >> ${quotedLog}
if [ "$1" = "simctl" ] && [ "$2" = "launch" ]; then
  printf 'config-at-launch:%s\\n' "$(tr '\\t\\n' '  ' < ${quotedConfig} 2>/dev/null)" >> ${quotedLog}
fi
exit 0
`,
        },
        async () => {
          writeRawState(JSON.stringify({ launchArgs: [], capabilities: {} }));
          await launchAppAsync(UDID, {
            bundleId: "explicit.app",
            launchArgs: [],
            capabilities: { enable: ["camera"] },
          });
          const calls = readFileSync(log, "utf-8").split("\n");
          expect(calls.find((line) => line.startsWith("config-at-launch:"))).toContain(
            "/camera.dylib",
          );
        },
      );
    } finally {
      clearRegisteredCapabilities();
    }
  });
});

test("launching with unchanged capabilities reads the device environment and sets nothing", async () => {
  const log = join(stateDir(), "simctl-noop-calls");
  const environment = join(stateDir(), "launchctl-noop-environment.json");
  writeFileSync(log, "");
  writeFileSync(environment, "{}");
  clearRegisteredCapabilities();
  registerCapability({
    name: "camera",
    defaultEnabled: false,
    scope: "allApps",
    async setEnabled() {
      return { dylib: "/camera.dylib" };
    },
  });
  try {
    await withShimsAsync(
      {
        xcrun: `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, args.join(" ") + "\\n");
const values = JSON.parse(fs.readFileSync(${JSON.stringify(environment)}, "utf8"));
if (args[1] === "spawn" && args[3] === "launchctl") {
  const [operation, name, value] = args.slice(4);
  if (operation === "getenv") console.log(values[name] ?? "");
  if (operation === "setenv") values[name] = value;
  if (operation === "unsetenv") delete values[name];
  fs.writeFileSync(${JSON.stringify(environment)}, JSON.stringify(values));
}
`,
      },
      async () => {
        await applyDefaultCapabilities(UDID, null, { enable: ["camera"] });
        const armed = readFileSync(environment, "utf8");
        const launchctl = () => {
          const calls = readFileSync(log, "utf8").trim().split("\n");
          writeFileSync(log, "");
          return calls
            .filter((line) => line.includes(" launchctl "))
            .map((line) => line.split(" ").slice(4, 6).join(" "));
        };
        launchctl();

        await launchApp(UDID, { bundleId: "explicit.app" });
        expect(launchctl()).toEqual([
          "getenv DYLD_INSERT_LIBRARIES",
          "getenv SERVE_SIM_CAPABILITIES_CONFIG",
          "getenv DYLD_INSERT_LIBRARIES",
        ]);
        expect(readFileSync(environment, "utf8")).toBe(armed);

        // A reboot clears launchd's values, so the next launch must arm the device again.
        writeFileSync(environment, "{}");
        await launchApp(UDID, { bundleId: "explicit.app" });
        expect(launchctl().filter((call) => call.startsWith("setenv"))).toEqual([
          "setenv SERVE_SIM_CAPABILITIES_CONFIG",
          "setenv DYLD_INSERT_LIBRARIES",
        ]);
        expect(JSON.parse(readFileSync(environment, "utf8"))).toEqual(JSON.parse(armed));
      },
    );
  } finally {
    clearRegisteredCapabilities();
  }
});

describe("armCapabilityLoader", () => {
  beforeAll(() => {
    expect(existsSync(capabilityLoaderPath()), "build the capability loader before testing").toBe(
      true,
    );
  });
  test("republishes the config before arming so a dead session's capability cannot load", async () => {
    const log = join(stateDir(), "simctl-arm-calls");
    const quotedLog = "'" + log.replaceAll("'", "'\\''") + "'";
    const quotedConfig = "'" + capabilityConfigPath(UDID).replaceAll("'", "'\\''") + "'";
    const dead = 999_999;
    writeRawState(
      JSON.stringify({
        launchArgs: [],
        sessionPids: [],
        capabilities: {
          camera: { name: "camera", scope: "allApps", dylib: "/camera.dylib", ownerPids: [dead] },
          probe: { name: "probe", scope: "allApps", dylib: "/probe.dylib", ownerPids: [] },
          live: { name: "live", scope: "allApps", dylib: "/live.dylib", ownerPids: [process.pid] },
        },
      }),
    );
    writeFileSync(
      capabilityConfigPath(UDID),
      "all\t/camera.dylib\t\t0\nall\t/probe.dylib\t\t0\nall\t/live.dylib\t\t0\n",
    );

    await withShimsAsync(
      {
        xcrun: `#!/bin/sh
printf '%s\\n' "$*" >> ${quotedLog}
if [ "$5" = "setenv" ] && [ "$6" = "DYLD_INSERT_LIBRARIES" ]; then
  printf 'config-at-arm:%s\\n' "$(cat ${quotedConfig} 2>/dev/null | tr '\\t\\n' '  ')" >> ${quotedLog}
fi
exit 0
`,
      },
      async () => {
        await armCapabilityLoader(UDID);
      },
    );

    const atArm = readFileSync(log, "utf-8")
      .split("\n")
      .find((line) => line.startsWith("config-at-arm:"));
    expect(atArm).toContain("/probe.dylib");
    expect(atArm).toContain("/live.dylib");
    expect(atArm).not.toContain("/camera.dylib");
    expect(readFileSync(capabilityConfigPath(UDID), "utf-8")).toBe(
      "all\t/probe.dylib\t\t0\nall\t/live.dylib\t\t0\n",
    );
  });
});

describe("childLaunchEnv", () => {
  test("inserts the capability dylib and the capability loader into the launched app", () => {
    const env = childLaunchEnv("/opt/injector.dylib", { SIMCAM_SHM_NAME: "/shm" });
    const inserted = env.SIMCTL_CHILD_DYLD_INSERT_LIBRARIES!.split(":");

    expect(inserted).toContain("/opt/injector.dylib");
    expect(inserted.some((path) => path.endsWith("libServeSimCapabilityLoader.dylib"))).toBe(true);
  });

  test("prefixes the capability environment so simctl passes it to the app", () => {
    expect(childLaunchEnv("/opt/injector.dylib", { SIMCAM_SHM_NAME: "/shm" })).toMatchObject({
      SIMCTL_CHILD_SIMCAM_SHM_NAME: "/shm",
    });
  });
});

describe("device reservation with shared capabilities", () => {
  const capability = (owners: unknown) => ({
    name: "camera",
    scope: "allApps",
    dylib: "/camera.dylib",
    ownerPids: owners,
  });

  test("reserves a device whose capability belongs only to this session", async () => {
    writeRawState(
      JSON.stringify({
        launchArgs: [],
        capabilities: { camera: capability([process.pid]) },
      }),
    );
    await reserveDeviceSession(UDID);
    expect(readLaunchState(UDID)?.exclusivePid).toBe(process.pid);
    expect(readLaunchState(UDID)?.capabilities.camera?.ownerPids).toEqual([process.pid]);
  });

  test("refuses a shared capability still held by another live session", async () => {
    writeRawState(
      JSON.stringify({
        launchArgs: [],
        capabilities: { camera: capability([process.pid, process.ppid]) },
      }),
    );
    await expect(reserveDeviceSession(UDID)).rejects.toThrow("another session still owns it");
    expect(readLaunchState(UDID)?.exclusivePid).toBeUndefined();
  });

  test("keeps persistent capabilities protected from adoption", () => {
    writeRawState(JSON.stringify({ launchArgs: [], capabilities: { camera: capability([]) } }));
    expect(() => assertDeviceOwnership(UDID, process.pid)).toThrow("another session still owns it");
  });

  test("preserves ownership checks for legacy capability records", () => {
    const legacy = {
      name: "camera",
      scope: "allApps",
      dylib: "/camera.dylib",
      ownerPid: process.ppid,
    };
    writeRawState(JSON.stringify({ launchArgs: [], capabilities: { camera: legacy } }));
    expect(() => assertDeviceOwnership(UDID, process.pid)).toThrow("another session still owns it");
  });

  test("refuses malformed owner arrays instead of treating them as unowned", () => {
    for (const owners of [null, process.pid, [null], ["123"], [0], [1]]) {
      writeRawState(
        JSON.stringify({ launchArgs: [], capabilities: { camera: capability(owners) } }),
      );
      expect(() => assertDeviceOwnership(UDID, process.pid)).toThrow("Cannot read ownership");
    }
  });

  test("releasing a capability preserves another session's device reservation", () => {
    writeRawState(
      JSON.stringify({
        launchArgs: [],
        exclusivePid: process.ppid,
        capabilities: { camera: capability([process.pid]) },
      }),
    );
    expect(releaseLaunchState(UDID, process.pid)).toBe(true);
    expect(readLaunchState(UDID)?.exclusivePid).toBe(process.ppid);
    expect(listCapabilities(UDID)).toEqual([]);
  });

  test("releasing the last owner also releases its own device reservation", () => {
    writeRawState(
      JSON.stringify({
        launchArgs: [],
        exclusivePid: process.pid,
        capabilities: { camera: capability([process.pid]) },
      }),
    );
    expect(releaseLaunchState(UDID, process.pid)).toBe(false);
    expect(readLaunchState(UDID)).toBeNull();
  });

  test("disabling the last capability retains the device reservation", async () => {
    writeRawState(
      JSON.stringify({
        launchArgs: [],
        exclusivePid: process.pid,
        capabilities: { camera: capability([]) },
      }),
    );
    await withShimsAsync({ xcrun: EXIT_0_SHIM }, () =>
      disableCapability(UDID, null, "camera", { relaunch: false }),
    );
    expect(readLaunchState(UDID)?.exclusivePid).toBe(process.pid);
    expect(listCapabilities(UDID)).toEqual([]);
  });
});

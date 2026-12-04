import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLOCK_LOCK_WAIT_MS, CLOCK_WRITE_TIMEOUT_MS, HOST_CLOCK } from "../clock";
import {
  clockCapabilityEnabled,
  clockDylib,
  clockFile,
  readClockOffset,
  requireClockSession,
  setClockCapability,
  writeClockOffset,
  type SimctlRead,
} from "../clock-capability";
import {
  CAPABILITY_LOADER_ABI,
  MAX_CONFIG_BYTES,
  capabilityConfigPath,
  capabilityLoaderPath,
  commitCapabilityConfig,
  formatCapabilityConfig,
} from "../capabilities/runtime/config";
import {
  clearLaunchState,
  readLaunchState,
  writeLaunchState,
  type RecordedCapability,
} from "../capabilities/runtime/state";
import { withLaunchStateLock } from "../capabilities/runtime/lock";
import { enableCapabilities, rearmCapabilityLoader } from "../capabilities";
import { launchApp } from "../launch-app";
import { RESIDENT_BOOT_CHECKS_MS, TIME_ZONE_LOCK_WAIT_MS } from "../time-zone";
import { readClock, writeClock } from "../ui-settings";
import { installShims } from "./helpers";
import { enrollResidentEgress } from "./resident-egress-helpers";

const UDID = "0F4E3A48-8F26-4A5D-9C7A-1B2C3D4E5F60";
let directory = "";
const previous = process.env.SERVE_SIM_STATE_DIR;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "clock-capability-"));
  process.env.SERVE_SIM_STATE_DIR = directory;
});

afterEach(() => {
  if (previous === undefined) delete process.env.SERVE_SIM_STATE_DIR;
  else process.env.SERVE_SIM_STATE_DIR = previous;
  rmSync(directory, { recursive: true, force: true });
});

test("a session that exits before the lock is taken is never recorded as owner", async () => {
  const session = Bun.spawn(["sleep", "30"]);
  writeLaunchState(UDID, { sessionPids: [session.pid], launchArgs: [], capabilities: {} });
  let change: Promise<void> | undefined;
  // The session's teardown holds the device lock while the clock change waits for it.
  await withLaunchStateLock(UDID, async () => {
    change = setClockCapability(UDID, true);
    await Bun.sleep(100);
    session.kill();
    await session.exited;
    clearLaunchState(UDID);
  });
  await expect(change!).rejects.toThrow(/needs a serve-sim session that owns the device/);
  expect(readLaunchState(UDID)).toBeNull();
});

test("turning the clock off without a session changes nothing", async () => {
  await setClockCapability(UDID, false);
  expect(readLaunchState(UDID)).toBeNull();
});

test("a live preview owner does not keep a clock enabled after shutdown or a new boot", async () => {
  const clock = { ...record("clock", clockDylib()), ownerPids: [process.pid], bootSession: "100" };
  writeLaunchState(UDID, { sessionPids: [process.pid], launchArgs: [], capabilities: { clock } });
  writeClockOffset(UDID, 60_000);
  for (const read of [
    async () => {
      throw new Error("Unable to lookup in current state: Shutdown");
    },
    async () => "200",
  ]) {
    expect(await clockCapabilityEnabled(UDID, read)).toBe(false);
    expect(
      await readClock(UDID, {
        ...readDeps,
        clockEnabled: (udid) => clockCapabilityEnabled(udid, read),
      }),
    ).toBe(HOST_CLOCK);
  }
});

test("a newer CLI refuses an older Hub owner before changing its offset", async () => {
  writeLaunchState(UDID, { sessionPids: [process.pid], launchArgs: [], capabilities: {} });
  writeClockOffset(UDID, 60_000);
  await expect(requireClockSession(UDID, armed)).rejects.toThrow(/upgrade.*restart.*session/i);
  await expect(setClockCapability(UDID, true, armed)).rejects.toThrow(/upgrade.*restart.*session/i);
  expect(readClockOffset(UDID)).toBe(60_000);
  expect(readLaunchState(UDID)?.capabilities).toEqual({});
});

for (const scenario of ["previous-boot clock", "current-boot clock", "nonclock startup"] as const)
  test(`app launch validates missing ${scenario} before changing launch state`, async () => {
    const missing = join(directory, "removed-install", "startup.dylib");
    const clock = { ...record("clock", missing), ownerPids: [process.pid] };
    const clipboard: RecordedCapability = {
      name: "clipboard",
      dylib: "/clipboard.dylib",
      scope: "allApps",
      bundleId: null,
      ownerPids: [process.pid],
    };
    const capabilities = {
      clock,
      clipboard,
      ...(scenario === "nonclock startup"
        ? { capture: { ...clock, name: "capture", bootSession: undefined } }
        : {}),
    };
    writeLaunchState(UDID, {
      sessionPids: [process.pid],
      launchArgs: [],
      capabilities,
    });
    const config = formatCapabilityConfig(capabilities);
    commitCapabilityConfig(UDID, config);
    const before = readLaunchState(UDID);
    const log = join(directory, "launch-calls");
    const shims = installShims({
      xcrun: `#!/usr/bin/env bun
import { appendFileSync } from "fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args.at(-1) === "managerpid") console.log(${JSON.stringify(scenario === "current-boot clock" ? "100" : "200")});
`,
    });
    try {
      const change = launchApp(UDID, { bundleId: "com.example.app", restart: true });
      if (scenario === "previous-boot clock") {
        await change;
        expect(readLaunchState(UDID)?.capabilities).toEqual({ clipboard });
        expect(readFileSync(capabilityConfigPath(UDID), "utf8")).toBe(
          formatCapabilityConfig({ clipboard }),
        );
        const calls: string[][] = readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(calls).toContainEqual(["simctl", "launch", UDID, "com.example.app"]);
        expect(calls.filter((args) => args.at(-1) === "managerpid")).toHaveLength(1);
      } else {
        await expect(change).rejects.toThrow(/Startup capability not built/);
        expect(readLaunchState(UDID)).toEqual(before);
        expect(readFileSync(capabilityConfigPath(UDID), "utf8")).toBe(config);
        const calls: string[][] = existsSync(log)
          ? readFileSync(log, "utf8")
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line))
          : [];
        expect(calls.every((args) => args.at(-1) === "managerpid")).toBe(true);
      }
    } finally {
      shims.restore();
    }
  });

for (const publication of ["clipboard", "rearm"] as const)
  test(`${publication} publication after a reboot drops only the old clock`, async () => {
    const clock = {
      ...record("clock", clockDylib()),
      ownerPids: [process.pid],
      bootSession: "100",
    };
    const clipboard: RecordedCapability = {
      name: "clipboard",
      dylib: "/clipboard.dylib",
      scope: "allApps",
      bundleId: null,
      ownerPids: [process.pid],
    };
    writeLaunchState(UDID, {
      sessionPids: [process.pid],
      launchArgs: [],
      capabilities: { clock, clipboard },
    });
    const shims = installShims({
      xcrun: '#!/bin/sh\ncase "$*" in *managerpid*) echo 200 ;; esac\n',
    });
    try {
      if (publication === "rearm") await rearmCapabilityLoader(UDID);
      else await enableCapabilities(UDID, null, [clipboard], { relaunch: false });
      expect(readLaunchState(UDID)?.capabilities.clock).toBeUndefined();
      expect(readLaunchState(UDID)?.capabilities.clipboard).toEqual(clipboard);
      expect(readFileSync(capabilityConfigPath(UDID), "utf8")).not.toContain("libServeSimClock");
    } finally {
      shims.restore();
    }
  });

test("a compatible session can set a fresh clock after clipboard repair for the new boot", async () => {
  const shims = installShims({ xcrun: '#!/bin/sh\ncase "$*" in *managerpid*) echo 200 ;; esac\n' });
  const read: SimctlRead = async (args) =>
    args.at(-1) === "managerpid" ? "200" : `${capabilityConfigPath(UDID)}\n`;
  try {
    await rearmCapabilityLoader(UDID);
    expect(readLaunchState(UDID)?.sessionLoaderAbis?.[process.pid]).toBe(1);
    await requireClockSession(UDID, read);
    await setClockCapability(UDID, true, read);
    const clock = readLaunchState(UDID)?.capabilities.clock;
    expect(clock?.ownerPids).toEqual([process.pid]);
    expect(clock?.bootSession).toBe("200");
    expect(await clockCapabilityEnabled(UDID, read)).toBe(true);
    expect(
      await clockCapabilityEnabled(UDID, async (args) =>
        args.at(-1) === "managerpid" ? "201" : `${capabilityConfigPath(UDID)}\n`,
      ),
    ).toBe(false);
  } finally {
    shims.restore();
  }
});

test("a clock-aware CLI does not grant an older live Hub owner its own ABI", async () => {
  const session = Bun.spawn(["sleep", "30"]);
  try {
    writeLaunchState(UDID, {
      sessionPids: [session.pid, process.pid],
      sessionLoaderAbis: { [process.pid]: 1 },
      launchArgs: [],
      capabilities: {},
    });
    await expect(requireClockSession(UDID, armed)).rejects.toThrow(/older capability loader/);
    await expect(setClockCapability(UDID, true, armed)).rejects.toThrow(/older capability loader/);
    expect(readLaunchState(UDID)?.sessionLoaderAbis?.[session.pid]).toBeUndefined();
  } finally {
    session.kill();
    await session.exited;
  }
});

// Sessions share a record, and each owner armed the loader that its apps may carry.
test("refuses a time while another owner of a shared record uses an older loader", async () => {
  const older = Bun.spawn(["sleep", "30"]);
  try {
    const clipboard: RecordedCapability = {
      name: "clipboard",
      dylib: "/clipboard.dylib",
      scope: "allApps",
      bundleId: null,
      ownerPids: [process.pid, older.pid],
    };
    const state = { launchArgs: [], capabilities: { clipboard } };
    writeLaunchState(UDID, { ...state, sessionLoaderAbis: { [process.pid]: 1 } });
    await expect(requireClockSession(UDID, armed)).rejects.toThrow(/older capability loader/);
    await expect(setClockCapability(UDID, true, armed)).rejects.toThrow(/older capability loader/);
    expect(readLaunchState(UDID)?.capabilities.clock).toBeUndefined();

    writeLaunchState(UDID, { ...state, sessionLoaderAbis: { [process.pid]: 1, [older.pid]: 1 } });
    await requireClockSession(UDID, armed);
  } finally {
    older.kill();
    await older.exited;
  }
});

// A resident egress boot arms the loader copy pinned at enrollment, not this install's loader.
// An older install recorded no ABI for its copy, which can lack the clock hooks: a copy that does
// not export them, like this fixture, has none, and only a cold start pins another one.
for (const arming of ["session start", "capability"] as const)
  test(`a resident boot refuses a time while its pinned loader has no ABI (${arming})`, async () => {
    enrollResidentEgress(UDID);
    writeClockOffset(UDID, 60_000);
    const clipboard: RecordedCapability = {
      name: "clipboard",
      dylib: "/clipboard.dylib",
      scope: "allApps",
      bundleId: null,
      ownerPids: [process.pid],
    };
    const shims = installShims({ xcrun: "#!/bin/sh\n" });
    try {
      if (arming === "session start") await rearmCapabilityLoader(UDID);
      else await enableCapabilities(UDID, null, [clipboard], { relaunch: false });
      expect(readLaunchState(UDID)?.sessionLoaderAbis?.[process.pid]).toBeUndefined();
      await expect(requireClockSession(UDID, armed)).rejects.toThrow(/cold-start.*egressGuard/);
      await expect(setClockCapability(UDID, true, armed)).rejects.toThrow(
        /cold-start.*egressGuard/,
      );
    } finally {
      shims.restore();
    }
    expect(readClockOffset(UDID)).toBe(60_000);
    expect(readLaunchState(UDID)?.capabilities.clock).toBeUndefined();
  });

test("a session on a resident boot records the ABI its enrollment recorded", async () => {
  enrollResidentEgress(UDID, { loaderAbi: CAPABILITY_LOADER_ABI });
  const shims = installShims({ xcrun: "#!/bin/sh\n" });
  try {
    await rearmCapabilityLoader(UDID);
  } finally {
    shims.restore();
  }
  expect(readLaunchState(UDID)?.sessionLoaderAbis?.[process.pid]).toBe(CAPABILITY_LOADER_ABI);
  await requireClockSession(UDID, armed);
});

/**
 * What an install from before the clock does when it rewrites the launch state: its enrollment
 * schema drops `resident.loaderAbi`, and its reader drops `sessionLoaderAbis`.
 */
function rewriteAsOlderInstall(udid: string): void {
  const file = join(directory, `launch-${udid}.json`);
  const state = JSON.parse(readFileSync(file, "utf8"));
  delete state.capabilities.egressGuard.resident.loaderAbi;
  delete state.sessionLoaderAbis;
  writeFileSync(file, JSON.stringify(state));
}

// The pinned loader still tells its ABI after such a rewrite: restarting the session, as the
// refusal asks, recovers the clock when that loader exports the wall-clock hook, and only then.
for (const [pinned, image, exportsHook] of [
  ["the built loader, which exports the wall-clock hook", () => capabilityLoaderPath(), true],
  ["the clock image, which only calls it", clockDylib, false],
] as const)
  test.skipIf(!existsSync(image()))(
    `a resident record an older install rewrote keeps the clock only by its pinned image: ${pinned}`,
    async () => {
      enrollResidentEgress(UDID, {
        loaderAbi: CAPABILITY_LOADER_ABI,
        loader: readFileSync(image()),
      });
      // The boot that `armed` reports.
      const shims = installShims({
        xcrun: '#!/bin/sh\ncase "$*" in *managerpid*) echo 100 ;; esac\n',
      });
      try {
        await rearmCapabilityLoader(UDID);
        await requireClockSession(UDID, armed);

        rewriteAsOlderInstall(UDID);
        expect(
          readLaunchState(UDID)?.capabilities.egressGuard?.resident?.loaderAbi,
        ).toBeUndefined();
        await expect(requireClockSession(UDID, armed)).rejects.toThrow(
          exportsHook ? /restart the owning/ : /cold-start.*egressGuard/,
        );

        await rearmCapabilityLoader(UDID);
        if (exportsHook) {
          expect(readLaunchState(UDID)?.sessionLoaderAbis?.[process.pid]).toBe(
            CAPABILITY_LOADER_ABI,
          );
          await requireClockSession(UDID, armed);
          await setClockCapability(UDID, true, armed);
          expect(readLaunchState(UDID)?.capabilities.clock?.ownerPids).toEqual([process.pid]);
        } else {
          expect(readLaunchState(UDID)?.sessionLoaderAbis?.[process.pid]).toBeUndefined();
          await expect(requireClockSession(UDID, armed)).rejects.toThrow(/cold-start.*egressGuard/);
          await expect(setClockCapability(UDID, true, armed)).rejects.toThrow(
            /cold-start.*egressGuard/,
          );
          expect(readLaunchState(UDID)?.capabilities.clock).toBeUndefined();
        }
      } finally {
        shims.restore();
      }
    },
  );

test("a reboot while a new clock is prepared fails and restores the offset", async () => {
  writeLaunchState(UDID, {
    sessionPids: [process.pid],
    sessionLoaderAbis: { [process.pid]: 1 },
    launchArgs: [],
    capabilities: {},
  });
  writeClockOffset(UDID, 60_000);
  const shims = installShims({ xcrun: '#!/bin/sh\ncase "$*" in *managerpid*) echo 201 ;; esac\n' });
  try {
    await expect(
      writeClock(UDID, "2030-01-01T00:00:00Z", {
        ...readDeps,
        requireSession: (udid) => requireClockSession(udid, armed),
        setCapability: (udid, enabled) =>
          setClockCapability(udid, enabled, async (args) =>
            args.at(-1) === "managerpid" ? "200" : "",
          ),
      }),
    ).rejects.toThrow(/restarted.*retry/i);
    expect(readClockOffset(UDID)).toBe(60_000);
    expect(readLaunchState(UDID)?.capabilities.clock).toBeUndefined();
  } finally {
    shims.restore();
  }
});

test("failed clock publication preserves ownership, offset, and nonclock records", async () => {
  const shims = installShims({
    xcrun:
      '#!/bin/sh\ncase "$*" in *managerpid*) echo 200 ;; *"setenv DYLD_INSERT_LIBRARIES"*) exit 1 ;; esac\n',
  });
  writeLaunchState(UDID, {
    sessionPids: [process.pid],
    sessionLoaderAbis: { [process.pid]: 1 },
    launchArgs: [],
    capabilities: {},
  });
  writeClockOffset(UDID, 60_000);
  const before = readLaunchState(UDID);
  try {
    await expect(
      writeClock(UDID, "2030-01-01T00:00:00Z", {
        ...readDeps,
        requireSession: (udid) => requireClockSession(udid, armed),
        setCapability: (udid, enabled) =>
          setClockCapability(udid, enabled, async (args) =>
            args.at(-1) === "managerpid" ? "200" : "",
          ),
      }),
    ).rejects.toThrow();
    expect(readClockOffset(UDID)).toBe(60_000);
    expect(readLaunchState(UDID)).toEqual(before);
  } finally {
    shims.restore();
  }
});

const EXITED = 2147483647;

function record(name: string, dylib: string): RecordedCapability {
  return {
    name,
    dylib,
    scope: "allApps",
    loadPhase: "startupAndDeferred",
    bootSession: "100",
    env: { SERVE_SIM_CLOCK_FILE: clockFile(UDID) },
    bundleId: null,
    ownerPids: [EXITED],
  };
}

// A session that died without its teardown leaves its record and the loader's config.
function leaveDeadSession(dylib: string): void {
  const clock = record("clock", dylib);
  writeLaunchState(UDID, { sessionPids: [EXITED], launchArgs: [], capabilities: { clock } });
  commitCapabilityConfig(UDID, formatCapabilityConfig({ clock }));
  writeClockOffset(UDID, 60_000);
}

// launchd of a booted device that still hands apps this device's loader config.
const armed: SimctlRead = async (args) =>
  args.at(-1) === "managerpid"
    ? "100"
    : args[0] === "spawn"
      ? `${capabilityConfigPath(UDID)}\n`
      : "";

const readDeps = {
  now: () => Date.UTC(2026, 10, 3),
  readZone: async () => "Asia/Tokyo",
  clockEnabled: (udid: string) => clockCapabilityEnabled(udid, armed),
};

test("reports the time apps keep while the config still names the clock image", async () => {
  leaveDeadSession(clockDylib());
  expect(await clockCapabilityEnabled(UDID, armed)).toBe(true);
  expect(await readClock(UDID, readDeps)).toBe("2026-11-03T09:01:00+09:00");
  await expect(setClockCapability(UDID, true, armed)).rejects.toThrow(
    /needs a serve-sim session.*keep the time an earlier session set until you set the clock to host/,
  );
});

test("host gives apps the Mac's time again without a session", async () => {
  leaveDeadSession(clockDylib());
  await writeClock(UDID, HOST_CLOCK, readDeps);
  // The config still names the image, so loaded images follow the offset file, now 0.
  expect(await clockCapabilityEnabled(UDID, armed)).toBe(true);
  expect(readClockOffset(UDID)).toBe(0);
  expect(await readClock(UDID, readDeps)).toBe(HOST_CLOCK);
});

test("reports the time apps keep when another serve-sim install left its clock image", async () => {
  // The Hub vendors its own serve-sim, so its clock image has another path than this one's.
  leaveDeadSession("/other-install/dist/capability-loader/libServeSimClock.dylib");
  expect(await clockCapabilityEnabled(UDID, armed)).toBe(true);
  expect(await readClock(UDID, readDeps)).toBe("2026-11-03T09:01:00+09:00");
  await expect(setClockCapability(UDID, true, armed)).rejects.toThrow(/earlier session set/);
});

// Apps that still follow the offset file of a session that died would see a refused time.
test("refuses a time without writing its offset when no session owns the device", async () => {
  leaveDeadSession(clockDylib());
  const written: number[] = [];
  const deps = {
    ...readDeps,
    requireSession: (udid: string) => requireClockSession(udid, armed),
    writeOffset: (_udid: string, offset: number) => void written.push(offset),
  };
  await expect(writeClock(UDID, "2030-01-01T00:00:00Z", deps)).rejects.toThrow(
    /needs a serve-sim session.*earlier session set/,
  );
  expect(written).toEqual([]);
  expect(readClockOffset(UDID)).toBe(60_000);

  clearLaunchState(UDID);
  rmSync(capabilityConfigPath(UDID));
  await expect(writeClock(UDID, "2030-01-01T00:00:00Z", deps)).rejects.toThrow(
    /needs a serve-sim session/,
  );
  expect(written).toEqual([]);
});

test("does not say apps keep a time once host gave them the Mac's", async () => {
  leaveDeadSession(clockDylib());
  const deps = { ...readDeps, requireSession: (udid: string) => requireClockSession(udid, armed) };
  await writeClock(UDID, HOST_CLOCK, deps);
  const refusal = writeClock(UDID, "2030-01-01T00:00:00Z", deps);
  await expect(refusal).rejects.toThrow(/needs a serve-sim session/);
  await expect(refusal).rejects.not.toThrow(/earlier session/);
  expect(readClockOffset(UDID)).toBe(0);
});

// The config is on the Mac, so it outlives a reboot or shutdown, which clears launchd's
// environment: no app then loads the loader or the clock image.
test("reports host when launchd no longer hands apps the config", async () => {
  leaveDeadSession(clockDylib());
  const launchd: Record<string, SimctlRead> = {
    "not booted": async () => {
      throw new Error("Unable to lookup in current state: Shutdown");
    },
    "without the variable": async () => "\n",
    "with another config": async () => "/elsewhere/capabilities.conf\n",
  };
  for (const [name, read] of Object.entries(launchd)) {
    expect([name, await clockCapabilityEnabled(UDID, read)]).toEqual([name, false]);
    expect(
      await readClock(UDID, {
        ...readDeps,
        clockEnabled: (udid) => clockCapabilityEnabled(udid, read),
      }),
    ).toBe(HOST_CLOCK);
    const refusal = setClockCapability(UDID, true, read);
    await expect(refusal).rejects.toThrow(/needs a serve-sim session/);
    await expect(refusal).rejects.not.toThrow(/earlier session/);
  }
});

test("asks launchd for the config only after a session died", async () => {
  leaveDeadSession(clockDylib());
  const asked: string[][] = [];
  const read: SimctlRead = async (args) => {
    asked.push(args);
    return armed(args);
  };
  expect(await clockCapabilityEnabled(UDID, read)).toBe(true);
  expect(asked).toEqual([["spawn", UDID, "launchctl", "getenv", "SERVE_SIM_CAPABILITIES_CONFIG"]]);
});

test("counts a config that apps inherit from the boot environment", async () => {
  leaveDeadSession(clockDylib());
  const booted: SimctlRead = async (args) =>
    args[0] === "getenv" ? `${capabilityConfigPath(UDID)}\n` : "\n";
  expect(await clockCapabilityEnabled(UDID, booted)).toBe(true);
});

// The dylib opens the config with O_NOFOLLOW, so a link fails to open and counts as listed.
test("counts a config that is a link as listed, as the dylib does", async () => {
  leaveDeadSession("/other/libServeSimOther.dylib");
  const target = join(directory, "elsewhere.conf");
  renameSync(capabilityConfigPath(UDID), target);
  symlinkSync(target, capabilityConfigPath(UDID));
  expect(await clockCapabilityEnabled(UDID, armed)).toBe(true);
  unlinkSync(target);
  expect(await clockCapabilityEnabled(UDID, armed)).toBe(true);
});

// The dylib reads at most 64 KiB - 1 bytes, and a config that fills them counts as listed.
test("counts a config too large to read whole as listed, as the dylib does", async () => {
  leaveDeadSession("/other/libServeSimOther.dylib");
  const config = readFileSync(capabilityConfigPath(UDID), "utf8");
  const padded = (size: number) => config + "\n".repeat(size - Buffer.byteLength(config));
  writeFileSync(capabilityConfigPath(UDID), padded(MAX_CONFIG_BYTES - 2));
  expect(await clockCapabilityEnabled(UDID, armed)).toBe(false);
  writeFileSync(capabilityConfigPath(UDID), padded(MAX_CONFIG_BYTES - 1));
  expect(await clockCapabilityEnabled(UDID, armed)).toBe(true);
});

// The dylib parses the config as a C string, so it stops at a NUL.
test("ignores what follows a NUL in the config, as the dylib does", async () => {
  leaveDeadSession(clockDylib());
  const config = readFileSync(capabilityConfigPath(UDID), "utf8");
  writeFileSync(capabilityConfigPath(UDID), `\0${config}`);
  expect(await clockCapabilityEnabled(UDID, armed)).toBe(false);
});

test("reports host once the config no longer names the clock image", async () => {
  leaveDeadSession("/other/libServeSimOther.dylib");
  expect(await clockCapabilityEnabled(UDID, armed)).toBe(false);
  expect(await readClock(UDID, readDeps)).toBe(HOST_CLOCK);
  const refusal = setClockCapability(UDID, true, armed);
  await expect(refusal).rejects.toThrow(/needs a serve-sim session/);
  await expect(refusal).rejects.not.toThrow(/earlier session/);
});

// The session's clock record from another install, as the config that holds it.
function holdOtherInstallRecord(sessionPid: number): { clock: RecordedCapability; config: string } {
  const clock = {
    ...record("clock", "/other-install/dist/capability-loader/libServeSimClock.dylib"),
    ownerPids: [sessionPid],
  };
  writeLaunchState(UDID, {
    sessionPids: [sessionPid],
    sessionLoaderAbis: { [sessionPid]: 1 },
    launchArgs: [],
    capabilities: { clock },
  });
  const config = formatCapabilityConfig({ clock });
  commitCapabilityConfig(UDID, config);
  return { clock, config };
}

// Recording it again from another install would withdraw the record while the loader arms, and
// apps would show the Mac's time until it is back. Its image follows the same offset file.
test("keeps a clock record the session holds from another install", async () => {
  const session = Bun.spawn(["sleep", "30"]);
  try {
    const { clock, config } = holdOtherInstallRecord(session.pid);
    // No simulator: a new record would need simctl to arm the loader.
    await setClockCapability(UDID, true, armed);
    expect(readLaunchState(UDID)?.capabilities.clock).toEqual(clock);
    expect(readFileSync(capabilityConfigPath(UDID), "utf8")).toBe(config);
  } finally {
    session.kill();
    await session.exited;
  }
});

// A reboot serve-sim did not see clears launchd, so apps started since load no loader.
test.skipIf(!existsSync(clockDylib()))(
  "arms the loader again for a kept clock record once launchd hands out no config",
  async () => {
    const log = join(directory, "simctl.log");
    const shims = installShims({
      xcrun: `#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\ncase "$*" in *managerpid*) echo 200 ;; esac\n`,
    });
    const session = Bun.spawn(["sleep", "30"]);
    try {
      holdOtherInstallRecord(session.pid);
      await setClockCapability(UDID, true, async (args) =>
        args.at(-1) === "managerpid" ? "200" : "\n",
      );
      const spawns = readFileSync(log, "utf8");
      expect(spawns).toContain(
        `setenv SERVE_SIM_CAPABILITIES_CONFIG ${capabilityConfigPath(UDID)}`,
      );
      expect(spawns).toContain("setenv DYLD_INSERT_LIBRARIES");
      expect(readLaunchState(UDID)?.capabilities.clock?.dylib).toBe(clockDylib());
      expect(readLaunchState(UDID)?.capabilities.clock?.bootSession).toBe("200");
    } finally {
      shims.restore();
      session.kill();
      await session.exited;
    }
  },
);

// The session holds a record but launchd hands out no config, so the write reads launchd, arms
// the loader, and launchd refuses the new insert, so it rolls back: its longest hold. The
// deadline covers it with the zone lock wait, 2 zone reads and 4 `date` spawns before the
// clock lock, the resident egress boot checks of the publish (counted in ui-settings.test.ts),
// and 30 s for the CLI to start.
test.skipIf(!existsSync(clockDylib()))(
  "the clock write deadline covers its longest publish and rollback",
  async () => {
    const log = join(directory, "simctl.log");
    const shims = installShims({
      xcrun: `#!/bin/sh
echo "$*" >> ${JSON.stringify(log)}
case "$*" in *managerpid*) echo 100 ;; esac
case "$*" in *"setenv DYLD_INSERT_LIBRARIES"*) exit 1 ;; esac
`,
    });
    const session = Bun.spawn(["sleep", "30"]);
    try {
      holdOtherInstallRecord(session.pid);
      await expect(setClockCapability(UDID, true)).rejects.toThrow();
      const spawns = readFileSync(log, "utf8").trim().split("\n");
      // The launchd reads that decide whether the record is kept, 15 s each.
      expect(spawns.slice(0, 5)).toEqual([
        `simctl spawn ${UDID} launchctl managerpid`,
        `simctl spawn ${UDID} launchctl getenv SERVE_SIM_CAPABILITIES_CONFIG`,
        `simctl getenv ${UDID} SERVE_SIM_CAPABILITIES_CONFIG`,
        `simctl spawn ${UDID} launchctl managerpid`,
        `simctl spawn ${UDID} launchctl managerpid`,
      ]);
      const publish = spawns.length - 5;
      expect(publish).toBe(7);
      const before = TIME_ZONE_LOCK_WAIT_MS + 2 * 30_000 + 4 * 5_000;
      const hold =
        CLOCK_LOCK_WAIT_MS + 90_000 + 5 * 15_000 + publish * 30_000 + RESIDENT_BOOT_CHECKS_MS;
      expect(CLOCK_WRITE_TIMEOUT_MS).toBe(before + hold + 30_000);
      expect(CLOCK_WRITE_TIMEOUT_MS).toBe(620_000);
    } finally {
      shims.restore();
      session.kill();
      await session.exited;
    }
  },
);

import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "fs";
import { HOST_CLOCK } from "../clock";
import { withClockLock } from "../clock-capability";
import { useTempStateDir, withShimsAsync } from "./helpers";
import { enrollResidentEgress } from "./resident-egress-helpers";
import { runHostActionAsync } from "../host-actions";
import { setTimeZoneCapability, timeZoneDylib } from "../time-zone-capability";
import { withTimeZoneLock } from "../time-zone-lock";
import {
  HOST_TIME_ZONE,
  RESIDENT_BOOT_CHECKS_MS,
  TIME_ZONE_LOCK_WAIT_MS,
  TIME_ZONE_WRITE_TIMEOUT_MS,
} from "../time-zone";
import {
  CONTENT_SIZE_CATEGORIES,
  UI_OPTIONS,
  UI_STATUS_METADATA_KEYS,
  getUiStatus,
  normalizeUiValue,
  parseUiArgs,
  readClock,
  readTimeZone,
  springBoardTimeZoneStale,
  uiStatusTable,
  writeClock,
  writeTimeZone,
  type ClockDeps,
  type SimExec,
  type TimeZoneDeps,
} from "../ui-settings";
import { UiInputError } from "../ui-input-error";

const UDID = "0F4E3A48-8F26-4A5D-9C7A-1B2C3D4E5F60";
const launchctl = (...args: string[]) => ["simctl", "spawn", UDID, "launchctl", ...args];
const GETENV = launchctl("getenv", "TZ");
const UNSETENV = launchctl("unsetenv", "TZ");
const setenv = (zone: string) => launchctl("setenv", "TZ", zone);
const BOOT_GETENV = ["simctl", "getenv", UDID, "TZ"];
const BOOT_GETENV_TIMEOUT = `\`xcrun simctl getenv ${UDID} TZ\` did not finish within 30 s.`;
const PRINT = launchctl("print", "system/com.apple.SpringBoard");
const springBoard = (pid: number) =>
  `system/com.apple.SpringBoard = {\n\tstate = running\n\tpid = ${pid}\n}`;

// writeTimeZone keeps SpringBoard's zone in the state directory.
const state = useTempStateDir();
beforeEach(() => {
  rmSync(state.dir, { recursive: true, force: true });
});
afterAll(() => state.restore());

test("status reports the host's actual time zone for host-default clock displays", async () => {
  const status = await getUiStatus(UDID);
  expect(status["host-time-zone"]).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  expect(Object.keys(status).sort()).toEqual(
    [...Object.keys(UI_OPTIONS), ...UI_STATUS_METADATA_KEYS].sort(),
  );
});

test("status samples the host clock in the selected zone before any override", async () => {
  setSystemTime(new Date("2030-01-01T00:00:00Z"));
  try {
    await withShimsAsync(
      {
        xcrun:
          '#!/bin/sh\ncase "$*" in *"launchctl getenv TZ") printf "Asia/Tokyo" ;; *) exit 1 ;; esac\n',
      },
      async () => {
        const status = await getUiStatus(UDID);
        expect(status.clock).toBe("host");
        expect(status["time-zone"]).toBe("Asia/Tokyo");
        expect(status["clock-host-time"]).toBe("2030-01-01T09:00:00+09:00");
      },
    );
  } finally {
    setSystemTime();
  }
});

test("the text status lists the options, not the read-only metadata", () => {
  expect(
    uiStatusTable({
      "host-time-zone": "Europe/Berlin",
      "clock-host-time": "2030-01-01T09:00:00+01:00",
      "springboard-time-zone-stale": "no",
      "time-zone": "host",
      clock: "host",
    }),
  ).toEqual([`${"time-zone".padEnd(20)} host`, `${"clock".padEnd(20)} host`]);
});

type Scripted = Array<[argv: string[], reply: string | Error]>;

function scriptedExec(script: Scripted): SimExec {
  return async (_file, args) => {
    const entry = script.find(([argv]) => argv.join("\0") === args.join("\0"));
    if (!entry) throw new Error(`unexpected xcrun ${args.join(" ")}`);
    if (entry[1] instanceof Error) throw entry[1];
    return entry[1];
  };
}

describe("parseUiArgs", () => {
  test("no args requests status", () => {
    expect(parseUiArgs([])).toEqual({ command: "status", json: false });
  });

  test("status with --json and -d", () => {
    expect(parseUiArgs(["status", "--json", "-d", "ABC"])).toEqual({
      command: "status",
      json: true,
      device: "ABC",
    });
  });

  test("get a single option", () => {
    expect(parseUiArgs(["appearance"])).toEqual({
      command: "get",
      option: "appearance",
      json: false,
    });
  });

  test("set an option with a value", () => {
    expect(parseUiArgs(["appearance", "dark", "-d", "ABC"])).toEqual({
      command: "set",
      option: "appearance",
      value: "dark",
      device: "ABC",
      json: false,
    });
  });

  test("unknown option is an error", () => {
    expect(parseUiArgs(["sound", "50"]).error).toMatch(/unknown option/i);
  });

  test("dangling -d/--device flag is an error", () => {
    expect(parseUiArgs(["appearance", "-d"]).error).toMatch(/requires a value/i);
    expect(parseUiArgs(["status", "--device"]).error).toMatch(/requires a value/i);
  });

  test("invalid value is an error", () => {
    expect(parseUiArgs(["appearance", "blue"]).error).toMatch(/invalid value/i);
  });

  test("color filter accepts vision-deficiency aliases", () => {
    expect(parseUiArgs(["color-filter", "protanopia"]).value).toBe("red-green");
    expect(parseUiArgs(["color-filter", "deuteranopia"]).value).toBe("green-red");
    expect(parseUiArgs(["color-filter", "tritanopia"]).value).toBe("blue-yellow");
    expect(parseUiArgs(["color-filter", "grayscale"]).value).toBe("grayscale");
  });

  test("text-size accepts categories and increment/decrement", () => {
    expect(parseUiArgs(["text-size", "large"]).value).toBe("large");
    expect(parseUiArgs(["text-size", "accessibility-medium"]).value).toBe("accessibility-medium");
    expect(parseUiArgs(["text-size", "increment"]).value).toBe("increment");
    expect(parseUiArgs(["text-size", "giant"]).error).toMatch(/invalid value/i);
  });
});

describe("normalizeUiValue", () => {
  test("toggles accept on/off synonyms", () => {
    for (const v of ["on", "true", "enabled", "1", "yes"]) {
      expect(normalizeUiValue("reduce-motion", v)).toBe("on");
    }
    for (const v of ["off", "false", "disabled", "0", "no"]) {
      expect(normalizeUiValue("reduce-motion", v)).toBe("off");
    }
  });

  test("non-toggle options pass through canonical values only", () => {
    expect(normalizeUiValue("liquid-glass", "tinted")).toBe("tinted");
    expect(normalizeUiValue("liquid-glass", "frosted")).toBeNull();
  });
});

describe("option catalogue", () => {
  test("covers every sidebar option", () => {
    expect(Object.keys(UI_OPTIONS).sort()).toEqual(
      [
        "appearance",
        "clock",
        "color-filter",
        "hardware-keyboard",
        "time-zone",
        "increase-contrast",
        "liquid-glass",
        "reduce-motion",
        "reduce-transparency",
        "show-borders",
        "text-size",
        "voiceover",
      ].sort(),
    );
  });

  test("content size categories span standard and accessibility ranges", () => {
    expect(CONTENT_SIZE_CATEGORIES).toHaveLength(12);
    expect(CONTENT_SIZE_CATEGORIES[0]).toBe("extra-small");
    expect(CONTENT_SIZE_CATEGORIES[3]).toBe("large");
    expect(CONTENT_SIZE_CATEGORIES[11]).toBe("accessibility-extra-extra-extra-large");
  });
});

describe("time-zone option", () => {
  test("takes IANA zones, canonicalized, or host", () => {
    expect(parseUiArgs(["time-zone", "europe/berlin", "-d", "ABC"])).toEqual({
      command: "set",
      option: "time-zone",
      value: "Europe/Berlin",
      device: "ABC",
      json: false,
    });
    expect(parseUiArgs(["time-zone", "host"]).value).toBe(HOST_TIME_ZONE);
    expect(parseUiArgs(["time-zone"])).toEqual({
      command: "get",
      option: "time-zone",
      json: false,
    });
  });

  test("names the accepted forms rather than listing 450 zones", () => {
    const { error } = parseUiArgs(["time-zone", "Mars/Olympus_Mons"]);
    expect(error).toMatch(/invalid value for time-zone: Mars\/Olympus_Mons/);
    expect(error).toMatch(/IANA zone/);
  });

  test("normalizes through the zone normalizer", () => {
    expect(normalizeUiValue("time-zone", "asia/tokyo")).toBe("Asia/Tokyo");
    expect(normalizeUiValue("time-zone", "system")).toBe(HOST_TIME_ZONE);
    expect(normalizeUiValue("time-zone", "nowhere")).toBeNull();
    expect(normalizeUiValue("time-zone", "SystemV/EST5")).toBeNull();
  });
});

describe("readTimeZone", () => {
  test("returns the TZ launchd reports", async () => {
    const exec = scriptedExec([[GETENV, "Asia/Tokyo"]]);
    expect(await readTimeZone(UDID, exec)).toBe("Asia/Tokyo");
  });

  test("maps an unset TZ (empty getenv output) to host", async () => {
    const exec = scriptedExec([
      [GETENV, ""],
      [BOOT_GETENV, ""],
    ]);
    expect(await readTimeZone(UDID, exec)).toBe(HOST_TIME_ZONE);
  });

  test("reports the TZ the simulator was booted with when launchd has none", async () => {
    const exec = scriptedExec([
      [GETENV, ""],
      [BOOT_GETENV, "UTC"],
    ]);
    expect(await readTimeZone(UDID, exec)).toBe("UTC");
  });

  test("surfaces simctl failures", async () => {
    const exec = scriptedExec([[GETENV, new Error("Invalid device: nope")]]);
    await expect(readTimeZone(UDID, exec)).rejects.toThrow(/Invalid device/);
  });

  test("maps simctl's not-found boot TZ to host", async () => {
    const exec = scriptedExec([
      [GETENV, ""],
      [BOOT_GETENV, new Error("'TZ' not found")],
    ]);
    expect(await readTimeZone(UDID, exec)).toBe(HOST_TIME_ZONE);
  });

  test("surfaces a failed boot TZ read instead of reporting host", async () => {
    const exec = scriptedExec([
      [GETENV, ""],
      [BOOT_GETENV, new Error(BOOT_GETENV_TIMEOUT)],
    ]);
    await expect(readTimeZone(UDID, exec)).rejects.toThrow(/did not finish within/);
  });
});

function timeZoneDeps(script: Scripted, capability: Error | null = null) {
  const exec = scriptedExec(script);
  const steps: Array<string[] | string> = [];
  const deps: TimeZoneDeps = {
    exec: async (file, args) => {
      steps.push(args);
      return exec(file, args);
    },
    writeZoneFile: (_udid, zone) => void steps.push(`file ${zone}`),
    setCapability: async (_udid, enabled) => {
      steps.push(`capability ${enabled ? "on" : "off"}`);
      if (capability) throw capability;
    },
  };
  return { deps, steps };
}

describe("writeTimeZone", () => {
  // TZ first: an app that starts between the two steps gets the new zone, and its dylib skips
  // the older file. The other order leaves that app in the old zone.
  test("sets TZ, writes the zone file and enables the capability, without restarting SpringBoard", async () => {
    const { deps, steps } = timeZoneDeps([
      [GETENV, ""],
      [BOOT_GETENV, ""],
      [PRINT, springBoard(100)],
      [setenv("Asia/Tokyo"), ""],
    ]);
    await writeTimeZone(UDID, "Asia/Tokyo", deps);
    expect(steps).toEqual([
      GETENV,
      BOOT_GETENV,
      PRINT,
      setenv("Asia/Tokyo"),
      "file Asia/Tokyo",
      "capability on",
      PRINT,
    ]);
  });

  test("publishes the host reset to both loaded and not-yet-loaded apps", async () => {
    const { deps, steps } = timeZoneDeps([
      [GETENV, "Asia/Tokyo"],
      [PRINT, springBoard(100)],
      [UNSETENV, ""],
      [BOOT_GETENV, ""],
    ]);
    await writeTimeZone(UDID, HOST_TIME_ZONE, deps);
    expect(steps).toEqual([
      GETENV,
      PRINT,
      UNSETENV,
      BOOT_GETENV,
      `file ${HOST_TIME_ZONE}`,
      "capability on",
      PRINT,
    ]);
  });

  test("refuses host while a boot TZ remains, and keeps the boot zone", async () => {
    const { deps, steps } = timeZoneDeps([
      [GETENV, ""],
      [BOOT_GETENV, "UTC"],
      [UNSETENV, ""],
      [setenv("UTC"), ""],
    ]);
    const write = writeTimeZone(UDID, HOST_TIME_ZONE, deps);
    await expect(write).rejects.toBeInstanceOf(UiInputError);
    await expect(write).rejects.toThrow(/booted with TZ=UTC.*SIMCTL_CHILD_TZ/);
    expect(steps).toEqual([
      GETENV,
      BOOT_GETENV,
      PRINT,
      UNSETENV,
      BOOT_GETENV,
      setenv("UTC"),
      "file UTC",
      PRINT,
    ]);
  });

  test("puts the previous zone back when host would leave a boot TZ", async () => {
    const { deps, steps } = timeZoneDeps([
      [GETENV, "Asia/Tokyo"],
      [UNSETENV, ""],
      [BOOT_GETENV, "UTC"],
      [setenv("Asia/Tokyo"), ""],
    ]);
    await expect(writeTimeZone(UDID, HOST_TIME_ZONE, deps)).rejects.toThrow(/TZ=UTC/);
    expect(steps.slice(-3)).toEqual([setenv("Asia/Tokyo"), "file Asia/Tokyo", PRINT]);
  });

  test("still applies an unchanged zone", async () => {
    const { deps, steps } = timeZoneDeps([
      [GETENV, "Asia/Tokyo"],
      [setenv("Asia/Tokyo"), ""],
    ]);
    await writeTimeZone(UDID, "Asia/Tokyo", deps);
    expect(steps).toContain("capability on");
  });

  test("puts the previous zone back when setenv fails", async () => {
    const { deps, steps } = timeZoneDeps([
      [GETENV, "Europe/Berlin"],
      [setenv("Asia/Tokyo"), new Error("launchctl: Could not set environment")],
      [setenv("Europe/Berlin"), ""],
    ]);
    await expect(writeTimeZone(UDID, "Asia/Tokyo", deps)).rejects.toThrow(/Could not set/);
    expect(steps).toEqual([
      GETENV,
      PRINT,
      setenv("Asia/Tokyo"),
      setenv("Europe/Berlin"),
      "file Europe/Berlin",
      PRINT,
    ]);
  });

  // Same order as the change: an app that starts between the two steps gets the restored zone
  // from launchd. File first would leave it in the failed zone, because its dylib skips a file
  // older than the app.
  test("puts the previous zone back, TZ first, when the capability cannot be enabled", async () => {
    const { deps, steps } = timeZoneDeps(
      [
        [GETENV, ""],
        [BOOT_GETENV, ""],
        [setenv("Asia/Tokyo"), ""],
        [UNSETENV, ""],
      ],
      new Error("Capability loader not built"),
    );
    await expect(writeTimeZone(UDID, "Asia/Tokyo", deps)).rejects.toThrow(/not built/);
    expect(steps).toEqual([
      GETENV,
      BOOT_GETENV,
      PRINT,
      setenv("Asia/Tokyo"),
      "file Asia/Tokyo",
      "capability on",
      UNSETENV,
      `file ${HOST_TIME_ZONE}`,
      PRINT,
    ]);
  });

  // `host` was read with no boot TZ, so a failed boot read during the rollback cannot keep the
  // new zone in the file while launchd's TZ is already unset.
  test("puts host back without a second boot TZ read", async () => {
    const { deps, steps } = timeZoneDeps(
      [
        [GETENV, ""],
        [BOOT_GETENV, ""],
        [setenv("Asia/Tokyo"), ""],
        [UNSETENV, ""],
      ],
      new Error("Capability loader not built"),
    );
    const exec = deps.exec!;
    let bootReads = 0;
    // A second boot read would time out.
    deps.exec = async (file, args) => {
      if (args.join(" ") === BOOT_GETENV.join(" ") && ++bootReads > 1) {
        throw new Error(BOOT_GETENV_TIMEOUT);
      }
      return exec(file, args);
    };
    const error = await writeTimeZone(UDID, "Asia/Tokyo", deps).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(AggregateError);
    expect((error as Error).message).toBe("Capability loader not built");
    expect(steps.slice(-4)).toEqual(["capability on", UNSETENV, `file ${HOST_TIME_ZONE}`, PRINT]);
  });

  // launchd may still have the new zone: putting the previous zone in the file would switch
  // running apps back while apps started later, and timeZone.get, keep the new zone.
  test("leaves the zone file and names both failures when TZ cannot be put back", async () => {
    const { deps, steps } = timeZoneDeps(
      [
        [GETENV, "Europe/Berlin"],
        [setenv("Asia/Tokyo"), ""],
        [setenv("Europe/Berlin"), new Error("`xcrun simctl spawn` did not finish within 30 s.")],
      ],
      new Error("Capability loader not built"),
    );
    const write = writeTimeZone(UDID, "Asia/Tokyo", deps);
    await expect(write).rejects.toBeInstanceOf(AggregateError);
    await expect(write).rejects.toThrow(
      /Asia\/Tokyo or put Europe\/Berlin back, so the simulator may keep Asia\/Tokyo\.\n.*not built\n.*did not finish/,
    );
    expect(steps.slice(-4)).toEqual([
      "file Asia/Tokyo",
      "capability on",
      setenv("Europe/Berlin"),
      PRINT,
    ]);
  });

  // A hung simctl can time out both setenvs; launchd may hold either zone, so no file is written.
  test("writes no zone file when neither TZ change finishes", async () => {
    const timeout = new Error("`xcrun simctl spawn` did not finish within 30 s.");
    const { deps, steps } = timeZoneDeps([
      [GETENV, "Europe/Berlin"],
      [setenv("Asia/Tokyo"), timeout],
      [setenv("Europe/Berlin"), timeout],
    ]);
    await expect(writeTimeZone(UDID, "Asia/Tokyo", deps)).rejects.toBeInstanceOf(AggregateError);
    expect(steps).toEqual([GETENV, PRINT, setenv("Asia/Tokyo"), setenv("Europe/Berlin"), PRINT]);
  });

  test("runs one change at a time per device, so two callers cannot interleave", async () => {
    const steps: string[] = [];
    let launchdTz = "";
    const deps = (tag: string): TimeZoneDeps => ({
      exec: async (_file, args) => {
        await Bun.sleep(20);
        if (args[1] === "getenv") return "";
        const verb = args[4];
        if (verb === "getenv") return launchdTz;
        if (verb === "setenv") launchdTz = args[6]!;
        if (verb === "print") return "";
        steps.push(`${tag} ${verb}`);
        return "";
      },
      writeZoneFile: () => void steps.push(`${tag} file`),
      setCapability: async () => {
        await Bun.sleep(20);
        steps.push(`${tag} capability`);
      },
    });
    await Promise.all([
      writeTimeZone(UDID, "Asia/Tokyo", deps("a")),
      writeTimeZone(UDID, "Europe/Berlin", deps("b")),
    ]);
    const first = steps[0]!.split(" ")[0];
    const second = first === "a" ? "b" : "a";
    expect(steps).toEqual([
      `${first} setenv`,
      `${first} file`,
      `${first} capability`,
      `${second} setenv`,
      `${second} file`,
      `${second} capability`,
    ]);
  });

  test("puts the previous zone back when the boot TZ cannot be read", async () => {
    const { deps, steps } = timeZoneDeps([
      [GETENV, "Asia/Tokyo"],
      [UNSETENV, ""],
      [BOOT_GETENV, new Error(BOOT_GETENV_TIMEOUT)],
      [setenv("Asia/Tokyo"), ""],
    ]);
    await expect(writeTimeZone(UDID, HOST_TIME_ZONE, deps)).rejects.toThrow(
      /did not finish within/,
    );
    expect(steps).toEqual(expect.arrayContaining(["file Asia/Tokyo", setenv("Asia/Tokyo")]));
    expect(steps).not.toContain("capability on");
  });

  // The boot TZ refusal and the failed restore both reach the caller.
  test("names the boot TZ when host cannot put the previous zone back", async () => {
    const { deps } = timeZoneDeps([
      [GETENV, "Europe/Berlin"],
      [UNSETENV, ""],
      [BOOT_GETENV, "Asia/Tokyo"],
      [setenv("Europe/Berlin"), new Error("launchctl: Could not set")],
    ]);
    const write = writeTimeZone(UDID, HOST_TIME_ZONE, deps);
    await expect(write).rejects.toBeInstanceOf(AggregateError);
    await expect(write).rejects.toThrow(
      /put Europe\/Berlin back.*\n.*booted with TZ=Asia\/Tokyo.*\n.*Could not set$/,
    );
  });

  test("a held kernel lock refuses a second writer at its deadline", async () => {
    await withTimeZoneLock(UDID, async () => {
      await expect(withTimeZoneLock(UDID.toLowerCase(), async () => {}, 0)).rejects.toThrow(
        /Another time zone change.*try again/,
      );
    });
    expect(await withTimeZoneLock(UDID, async () => "released", 0)).toBe("released");
  });

  // The longest hold: `host` over `host`, the capability and the rollback failing, so every step
  // runs. The capability adds up to 7 spawns under the device lock (90 s): a snapshot (2), arming
  // (3) and its restore (2) in manager.ts. With resident egress, it also checks the boot.
  test("the caller's deadline covers the lock wait and the longest hold", async () => {
    let spawns = 0;
    let unsets = 0;
    const write = writeTimeZone(UDID, HOST_TIME_ZONE, {
      exec: async (_file, args) => {
        spawns++;
        // The rollback's unsetenv.
        if (args[4] === "unsetenv" && ++unsets === 2) throw new Error("launchctl: Could not unset");
        if (args[4] === "print") return springBoard(100);
        return "";
      },
      writeZoneFile: () => {},
      setCapability: async () => {
        throw new Error("Capability loader not built");
      },
    });
    await expect(write).rejects.toBeInstanceOf(AggregateError);
    expect(spawns).toBe(7);
    // 15 s reads the boot identity when a clock record is present.
    const holder = 90_000 + (spawns + 7) * 30_000 + 15_000 + RESIDENT_BOOT_CHECKS_MS;
    // The wait does not outlast another holder, but the caller's deadline covers its own wait,
    // then its own longest hold, then 30 s for the CLI to start, and no more.
    expect(TIME_ZONE_WRITE_TIMEOUT_MS).toBe(TIME_ZONE_LOCK_WAIT_MS + holder + 30_000);
    expect(TIME_ZONE_WRITE_TIMEOUT_MS).toBe(660_000);
  });

  // The capability's longest publish on a Simulator with resident egress: launchd refuses the new
  // insert, so it rolls back. It checks the boot for its snapshot (1), while it arms (2) and in its
  // restore (2), each time through the egress helper, which has 15 s (egress-resources.ts).
  test.skipIf(!existsSync(timeZoneDylib()))(
    "the caller's deadline covers the resident boot checks of the longest publish",
    async () => {
      const { bootChecks } = enrollResidentEgress(UDID);
      await withShimsAsync(
        {
          xcrun:
            '#!/bin/sh\ncase "$*" in *"launchctl setenv DYLD_INSERT_LIBRARIES"*) exit 1 ;; esac\n',
        },
        async () => {
          await expect(setTimeZoneCapability(UDID, true)).rejects.toThrow(
            /launchctl setenv DYLD_INSERT_LIBRARIES/,
          );
        },
      );
      const checks = readFileSync(bootChecks, "utf8").split("\n").length - 1;
      expect(checks).toBe(5);
      expect(RESIDENT_BOOT_CHECKS_MS).toBe(checks * 15_000);
    },
  );
});

describe("SpringBoard's zone", () => {
  // A scripted simulator: launchd's TZ and SpringBoard's pid, which a restart changes.
  function simulator(tz = "") {
    const sim = { tz, pid: 100 };
    const exec: SimExec = async (_file, args) => {
      const verb = args[4];
      if (verb === "getenv") return sim.tz;
      if (verb === "setenv") sim.tz = args[6]!;
      if (verb === "unsetenv") sim.tz = "";
      if (verb === "print") return springBoard(sim.pid);
      return "";
    };
    const deps: TimeZoneDeps = { exec, writeZoneFile: () => {}, setCapability: async () => {} };
    return { sim, exec, set: (zone: string) => writeTimeZone(UDID, zone, deps) };
  }

  const timeout = () => new Error("`xcrun simctl spawn` did not finish within 30 s.");
  // Fails the pid reads that `failing` picks, counted from 1 over one write.
  function unreadablePrint(exec: SimExec, failing: (read: number) => boolean): TimeZoneDeps {
    let reads = 0;
    return {
      exec: async (file, args) => {
        if (args[4] === "print" && failing(++reads)) throw timeout();
        return exec(file, args);
      },
      writeZoneFile: () => {},
      setCapability: async () => {},
    };
  }

  // The status bar clock shows the zone SpringBoard started with, which no read can name later.
  test("a failed pid read with no record keeps the previous zone, stale until a restart", async () => {
    const { sim, exec, set } = simulator();
    await writeTimeZone(
      UDID,
      "Asia/Tokyo",
      unreadablePrint(exec, () => true),
    );
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("yes");
    await set("Europe/Berlin");
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("yes");
    await set("Asia/Tokyo");
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("yes");
    // It may have restarted in Tokyo before Berlin, which no read can show.
    await set(HOST_TIME_ZONE);
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("yes");
    sim.pid = 200;
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("no");
  });

  // SpringBoard restarts in Tokyo after a record with no pid, so host is a change for it.
  test("a later change adds its previous zone and its pid to a record with no pid", async () => {
    const { sim, exec, set } = simulator();
    await writeTimeZone(
      UDID,
      "Asia/Tokyo",
      unreadablePrint(exec, () => true),
    );
    sim.pid = 101;
    await set("Europe/Berlin");
    await set(HOST_TIME_ZONE);
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("yes");
    sim.pid = 102;
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("no");
  });

  test("a failed pid read adds its previous zone to a record with no pid", async () => {
    const { sim, exec, set } = simulator();
    await writeTimeZone(
      UDID,
      "Asia/Tokyo",
      unreadablePrint(exec, () => true),
    );
    sim.pid = 101;
    await writeTimeZone(
      UDID,
      "Europe/Berlin",
      unreadablePrint(exec, () => true),
    );
    await set(HOST_TIME_ZONE);
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("yes");
  });

  // A running SpringBoard with a pid cannot show that it restarted since then.
  test("a record with no pid stays stale until the restart action succeeds", async () => {
    const { sim, exec } = simulator();
    await writeTimeZone(
      UDID,
      "Asia/Tokyo",
      unreadablePrint(exec, () => true),
    );
    sim.pid = 200;
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("yes");
    const restart = () =>
      runHostActionAsync({ action: "springboard.restart", params: { udid: UDID } }, "serve-sim");
    await withShimsAsync({ xcrun: "#!/bin/sh\nexit 1\n" }, async () => {
      expect((await restart()).exitCode).toBe(1);
    });
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("yes");
    await withShimsAsync({ xcrun: "#!/bin/sh\nexit 0\n" }, async () => {
      expect((await restart()).exitCode).toBe(0);
    });
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("no");
  });

  test("restart waits for a concurrent time-zone write before clearing its warning", async () => {
    const { sim, exec } = simulator();
    let enterWrite!: () => void;
    let finishWrite!: () => void;
    const entered = new Promise<void>((resolve) => (enterWrite = resolve));
    const finish = new Promise<void>((resolve) => (finishWrite = resolve));
    const write = writeTimeZone(UDID, "Asia/Tokyo", {
      ...unreadablePrint(exec, () => false),
      setCapability: async () => {
        enterWrite();
        await finish;
      },
    });
    await entered;
    try {
      await withShimsAsync({ xcrun: "#!/bin/sh\nexit 0\n" }, async () => {
        let restarted = false;
        const restart = runHostActionAsync(
          { action: "springboard.restart", params: { udid: UDID } },
          "serve-sim",
        ).then((result) => {
          restarted = true;
          return result;
        });
        try {
          await Bun.sleep(100);
          expect(restarted).toBe(false);
        } finally {
          finishWrite();
          await write;
          sim.pid = 200;
          expect((await restart).exitCode).toBe(0);
        }
        expect(await springBoardTimeZoneStale(UDID, exec)).toBe("no");
      });
    } finally {
      finishWrite();
      await write;
    }
  });

  test("keeps a warning if SpringBoard restarts or starts during the change", async () => {
    const { sim, exec } = simulator("Europe/Berlin");
    const restarting = (pid: number | null): TimeZoneDeps => ({
      exec: async (file, args) => {
        if (args[4] === "print" && sim.pid === 0) throw new Error("Could not find service");
        return exec(file, args);
      },
      writeZoneFile: () => {},
      setCapability: async () => {
        sim.pid = pid ?? 0;
      },
    });
    await writeTimeZone(UDID, "Asia/Tokyo", restarting(200));
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("yes");
    sim.pid = 201;
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("no");
    // Not running when the change starts: the one that starts during it may show either zone.
    sim.pid = 0;
    await writeTimeZone(UDID, "Europe/Berlin", restarting(300));
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("yes");
    sim.pid = 301;
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("no");
  });

  test("retains both possible zones when SpringBoard restarts during a change", async () => {
    const { sim, exec, set } = simulator();
    await writeTimeZone(UDID, "Asia/Tokyo", {
      ...unreadablePrint(exec, () => false),
      setCapability: async () => {
        sim.pid = 200;
      },
    });
    await set(HOST_TIME_ZONE);
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("yes");
    sim.pid = 201;
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("no");
  });

  test("a failed status pid read does not hide a stale warning", async () => {
    const { sim, exec, set } = simulator();
    await set("Asia/Tokyo");
    expect(await springBoardTimeZoneStale(UDID, unreadablePrint(exec, () => true).exec)).toBe(
      "yes",
    );
    sim.pid = 200;
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("no");
  });

  test("a failed pid read after the change keeps the warning for an ambiguous restart", async () => {
    const { sim, exec, set } = simulator();
    await writeTimeZone(
      UDID,
      "Asia/Tokyo",
      unreadablePrint(exec, (read) => read === 2),
    );
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("yes");
    sim.pid = 200;
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("yes");
    await set("Europe/Berlin");
    sim.pid = 201;
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("no");
  });

  test("a zone change leaves SpringBoard stale until the zone is set back", async () => {
    const { exec, set } = simulator();
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("no");
    await set("Asia/Tokyo");
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("yes");
    await set("Europe/Berlin");
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("yes");
    await set(HOST_TIME_ZONE);
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("no");
  });

  test("a SpringBoard restart from anywhere ends it", async () => {
    const { sim, exec, set } = simulator();
    await set("Asia/Tokyo");
    sim.pid = 200;
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("no");
    // The new SpringBoard started in Tokyo, so host is now a change for it.
    await set(HOST_TIME_ZONE);
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("yes");
    await set("Asia/Tokyo");
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("no");
  });

  test("an unchanged zone, or no SpringBoard, is not stale", async () => {
    const { exec, set } = simulator("Asia/Tokyo");
    await set("Asia/Tokyo");
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("no");
    const gone = simulator();
    const noSpringBoard: SimExec = async (file, args) => {
      if (args[4] === "print") throw new Error("Could not find service");
      return gone.exec(file, args);
    };
    await writeTimeZone(UDID, "Asia/Tokyo", {
      exec: noSpringBoard,
      writeZoneFile: () => {},
      setCapability: async () => {},
    });
    expect(await springBoardTimeZoneStale(UDID, gone.exec)).toBe("no");
  });

  // A timeout is not "no SpringBoard": the one that started in host may still run.
  test("a failed pid read keeps the record's zone and adds the previous one", async () => {
    const { sim, exec, set } = simulator();
    await set("Asia/Tokyo");
    const unreadable: SimExec = async (file, args) => {
      if (args[4] === "print") throw new Error("`xcrun simctl spawn` did not finish within 30 s.");
      return exec(file, args);
    };
    await writeTimeZone(UDID, "Europe/Berlin", {
      exec: unreadable,
      writeZoneFile: () => {},
      setCapability: async () => {},
    });
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("yes");
    // It may have restarted in Tokyo since the record, which no read can show.
    await set(HOST_TIME_ZONE);
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("yes");
    // That change read the pid, so a restart from anywhere ends it.
    sim.pid = 200;
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("no");
  });

  // SpringBoard restarted outside the action, so the record's pid is gone, and shows Tokyo.
  test("a failed pid read drops the pid of a record from an earlier SpringBoard", async () => {
    const { sim, exec, set } = simulator();
    await set("Asia/Tokyo");
    sim.pid = 200;
    await writeTimeZone(
      UDID,
      "Europe/Berlin",
      unreadablePrint(exec, () => true),
    );
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("yes");
    // The record names host and Tokyo, so host alone does not end it: SpringBoard shows Tokyo.
    await set(HOST_TIME_ZONE);
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("yes");
    await set("Asia/Tokyo");
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("yes");
  });

  // launchd may keep Tokyo while SpringBoard still shows Berlin.
  test("a change that cannot be put back leaves SpringBoard stale", async () => {
    const { exec } = simulator("Europe/Berlin");
    const write = writeTimeZone(UDID, "Asia/Tokyo", {
      exec: async (file, args) => {
        if (args[4] === "setenv" && args[6] === "Europe/Berlin") throw timeout();
        return exec(file, args);
      },
      writeZoneFile: () => {},
      setCapability: async () => {
        throw new Error("Capability loader not built");
      },
    });
    await expect(write).rejects.toBeInstanceOf(AggregateError);
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("yes");
  });

  test("a failed change keeps the record as it was", async () => {
    const { exec, set } = simulator();
    await set("Asia/Tokyo");
    await expect(
      writeTimeZone(UDID, "Europe/Berlin", {
        exec,
        writeZoneFile: () => {},
        setCapability: async () => {
          throw new Error("Capability loader not built");
        },
      }),
    ).rejects.toThrow(/not built/);
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("yes");
    await set(HOST_TIME_ZONE);
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("no");
  });

  test("keeps a warning if SpringBoard restarted before the failed zone was rolled back", async () => {
    const { sim, exec } = simulator("Europe/Berlin");
    await expect(
      writeTimeZone(UDID, "Asia/Tokyo", {
        ...unreadablePrint(exec, () => false),
        setCapability: async () => {
          expect(sim.tz).toBe("Asia/Tokyo");
          sim.pid = 200;
          throw new Error("Capability loader not built");
        },
      }),
    ).rejects.toThrow(/not built/);
    expect(sim.tz).toBe("Europe/Berlin");
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("yes");
    sim.pid = 201;
    expect(await springBoardTimeZoneStale(UDID, exec)).toBe("no");
  });
});

const NOW = Date.UTC(2026, 10, 3);

function clockDeps(zone = HOST_TIME_ZONE, capability: Error | null = null) {
  const steps: string[] = [];
  const deps: ClockDeps = {
    now: () => NOW,
    readZone: async () => zone,
    hostZone: () => "Europe/Berlin",
    readOffset: () => 5_000,
    requireSession: async () => {},
    writeOffset: (_udid, offset) => void steps.push(`offset ${offset}`),
    setCapability: async (_udid, enabled) => {
      steps.push(`capability ${enabled ? "on" : "off"}`);
      if (capability) throw capability;
    },
  };
  return { deps, steps };
}

describe("writeClock", () => {
  // The offset first: a dylib that loads when the capability turns on finds its directory.
  test("writes the offset to a time in UTC, then enables the capability", async () => {
    const { deps, steps } = clockDeps();
    await writeClock(UDID, "2026-11-04T00:00:00Z", deps);
    expect(steps).toEqual(["offset 86400000", "capability on"]);
  });

  test("reads a time without a zone in the simulator's zone", async () => {
    const { deps, steps } = clockDeps("Asia/Tokyo");
    await writeClock(UDID, "2026-11-03T10:00:00", deps);
    expect(steps[0]).toBe("offset 3600000");
  });

  test("converts with the Mac's zone rules, which the simulator reads", async () => {
    // Node 22's tz data has Vancouver at UTC-8 in November; the Mac's has UTC-7 all year.
    const { deps, steps } = clockDeps("America/Vancouver");
    const asked: string[] = [];
    deps.zoneOffset = async (zone) => {
      asked.push(zone);
      return -7 * 3_600_000;
    };
    await writeClock(UDID, "2026-11-03T09:00:00", deps);
    expect(steps[0]).toBe(`offset ${16 * 3_600_000}`);
    deps.readOffset = () => 16 * 3_600_000;
    deps.clockEnabled = () => true;
    expect(await readClock(UDID, deps)).toBe("2026-11-03T09:00:00-07:00");
    expect(new Set(asked)).toEqual(new Set(["America/Vancouver"]));
  });

  test("names no host zone when it refuses a time in it", async () => {
    const { deps } = clockDeps();
    // Berlin skips 02:30 on 2030-03-31.
    await expect(writeClock(UDID, "2030-03-31T02:30", deps)).rejects.toThrow(
      "2030-03-31T02:30 does not exist in the host's zone: daylight saving time skips it. Choose another time.",
    );
  });

  test("reads it in the Mac's zone when the simulator uses the Mac's", async () => {
    const { deps, steps } = clockDeps();
    // Berlin is UTC+1 in November.
    await writeClock(UDID, "2026-11-03T02:00:00", deps);
    expect(steps[0]).toBe("offset 3600000");
  });

  test("host writes no offset, so loaded dylibs return, then disables the capability", async () => {
    const { deps, steps } = clockDeps();
    await writeClock(UDID, HOST_CLOCK, deps);
    expect(steps).toEqual(["offset 0", "capability off"]);
  });

  test("a failed host reset preserves the shifted time reported to callers", async () => {
    const failure = new Error("capability configuration could not be withdrawn");
    const { deps, steps } = clockDeps("Asia/Tokyo", failure);
    let offset = 60_000;
    deps.readOffset = () => offset;
    deps.writeOffset = (_udid, value) => {
      offset = value;
      steps.push(`offset ${value}`);
    };
    deps.clockEnabled = () => true;
    const before = await readClock(UDID, deps);

    await expect(writeClock(UDID, HOST_CLOCK, deps)).rejects.toBe(failure);

    expect(await readClock(UDID, deps)).toBe(before);
    expect(steps).toEqual(["offset 0", "capability off", "offset 60000"]);
  });

  test("host can still be reset when the simulator's zone cannot be read", async () => {
    const { deps, steps } = clockDeps();
    deps.readZone = async () => {
      throw new Error("simctl timed out");
    };
    await writeClock(UDID, HOST_CLOCK, deps);
    expect(steps).toEqual(["offset 0", "capability off"]);
  });

  test("leaves the capability enabled if the host offset cannot be written", async () => {
    const { deps, steps } = clockDeps();
    const failure = new Error("offset file cannot be replaced");
    deps.writeOffset = () => {
      throw failure;
    };
    await expect(writeClock(UDID, HOST_CLOCK, deps)).rejects.toBe(failure);
    expect(steps).toEqual([]);
  });

  test("preserves the capability failure if restoring the offset also fails", async () => {
    const failure = new Error("capability configuration could not be withdrawn");
    const { deps, steps } = clockDeps(HOST_TIME_ZONE, failure);
    deps.writeOffset = (_udid, offset) => {
      if (offset !== 0) throw new Error("offset file cannot be restored");
      steps.push(`offset ${offset}`);
    };
    await expect(writeClock(UDID, HOST_CLOCK, deps)).rejects.toBe(failure);
    expect(steps).toEqual(["offset 0", "capability off"]);
  });

  test("serializes a reset after an in-flight set, leaving the clock at host time", async () => {
    const { deps, steps } = clockDeps();
    let started!: () => void;
    let finish!: () => void;
    const entered = new Promise<void>((resolve) => (started = resolve));
    const pending = new Promise<void>((resolve) => (finish = resolve));
    deps.setCapability = async (_udid, enabled) => {
      steps.push(`capability ${enabled ? "on" : "off"}`);
      if (enabled) {
        started();
        await pending;
      }
    };
    const set = writeClock(UDID, "2026-11-04T00:00:00Z", deps);
    await entered;
    const reset = writeClock(UDID, HOST_CLOCK, deps);
    finish();
    await Promise.all([set, reset]);
    expect(steps).toEqual(["offset 86400000", "capability on", "offset 0", "capability off"]);
  });

  // The zone lock comes first and is released before the clock lock, so a reset does not wait.
  test("reads a time without a zone after a running zone write, which may roll back", async () => {
    let launchdTz = "Europe/Berlin";
    const exec: SimExec = async (_file, args) => {
      if (args[1] === "getenv") return "";
      const verb = args[4];
      if (verb === "getenv") return launchdTz;
      if (verb === "setenv") launchdTz = args[6]!;
      return "";
    };
    let entered!: () => void;
    let fail!: () => void;
    const zoneEntered = new Promise<void>((resolve) => (entered = resolve));
    const zone = writeTimeZone(UDID, "Asia/Tokyo", {
      exec,
      writeZoneFile: () => {},
      setCapability: async () => {
        entered();
        await new Promise<void>((resolve) => (fail = resolve));
        throw new Error("Capability loader not built");
      },
    });
    await zoneEntered;
    expect(launchdTz).toBe("Asia/Tokyo");
    const { deps, steps } = clockDeps();
    deps.readZone = (udid) => readTimeZone(udid, exec);
    const set = writeClock(UDID, "2026-11-03T10:00:00", deps);
    await writeClock(UDID, HOST_CLOCK, deps);
    expect(steps).toEqual(["offset 0", "capability off"]);
    fail();
    await expect(zone).rejects.toThrow(/not built/);
    await set;
    // 10:00 in Berlin (UTC+1), the zone the write put back; in Tokyo it would be 1 h.
    expect(launchdTz).toBe("Europe/Berlin");
    expect(steps.slice(2)).toEqual([`offset ${9 * 3_600_000}`, "capability on"]);
  });

  test("a held clock lock refuses a second writer and permits independent zone changes", async () => {
    await withClockLock(UDID, async () => {
      await expect(withClockLock(UDID.toLowerCase(), async () => {}, 0)).rejects.toThrow(
        /Another clock change.*try again/,
      );
      expect(await withTimeZoneLock(UDID, async () => "zone", 0)).toBe("zone");
    });
    expect(await withClockLock(UDID, async () => "released", 0)).toBe("released");
  });

  test("writes nothing when no session owns the device", async () => {
    const { deps, steps } = clockDeps();
    deps.requireSession = async () => {
      throw new Error("needs a serve-sim session");
    };
    await expect(writeClock(UDID, "2026-11-04T00:00:00Z", deps)).rejects.toThrow(/session/);
    expect(steps).toEqual([]);
  });

  // The session can release the device between that check and the capability change.
  test("puts the previous offset back when no session owns the device", async () => {
    const { deps, steps } = clockDeps(HOST_TIME_ZONE, new Error("needs a serve-sim session"));
    await expect(writeClock(UDID, "2026-11-04T00:00:00Z", deps)).rejects.toThrow(/session/);
    expect(steps).toEqual(["offset 86400000", "capability on", "offset 5000"]);
  });

  test("needs no zone for a time that names its own", async () => {
    const { deps, steps } = clockDeps();
    deps.readZone = async () => {
      throw new Error("simctl timed out");
    };
    await writeClock(UDID, "2026-11-04T00:00:00Z", deps);
    expect(steps).toEqual(["offset 86400000", "capability on"]);
  });

  test("refuses a time before 1970", async () => {
    const { deps, steps } = clockDeps();
    await expect(writeClock(UDID, "1969-12-31T23:59:00Z", deps)).rejects.toThrow(/1970/);
    expect(steps).toEqual([]);
  });

  test("refuses a wall time that daylight saving time skips in the simulator's zone", async () => {
    const { deps, steps } = clockDeps("America/New_York");
    await expect(writeClock(UDID, "2030-03-10T02:30", deps)).rejects.toThrow(
      /does not exist in America\/New_York/,
    );
    expect(steps).toEqual([]);
  });

  test("refuses a time more than about 200 years away", async () => {
    const { deps, steps } = clockDeps();
    await expect(writeClock(UDID, "2299-01-01T00:00:00Z", deps)).rejects.toThrow(/200 years/);
    expect(steps).toEqual([]);
  });
});

describe("readClock", () => {
  test("reports host without an offset, else the shifted time now in the simulator's zone", async () => {
    const deps = (offset: number, zone: string, enabled = true): ClockDeps => ({
      readOffset: () => offset,
      now: () => NOW,
      readZone: async () => zone,
      hostZone: () => "Europe/Berlin",
      clockEnabled: () => enabled,
    });
    expect(await readClock(UDID, deps(0, "Asia/Tokyo"))).toBe(HOST_CLOCK);
    expect(await readClock(UDID, deps(60_000, "Asia/Tokyo"))).toBe("2026-11-03T09:01:00+09:00");
    expect(await readClock(UDID, deps(60_000, HOST_TIME_ZONE))).toBe("2026-11-03T01:01:00+01:00");
  });

  test("reports UTC when the simulator's zone cannot be read, so the time can still be reset", async () => {
    const value = await readClock(UDID, {
      readOffset: () => 60_000,
      now: () => NOW,
      readZone: async () => {
        throw new Error("simctl timed out");
      },
      clockEnabled: () => true,
    });
    expect(value).toBe("2026-11-03T00:01:00Z");
  });

  // The file outlives the session; apps use the host time once the config drops the clock image.
  test("reports host once the session that set the time has ended", async () => {
    expect(
      await readClock(UDID, {
        readOffset: () => 60_000,
        now: () => NOW,
        readZone: async () => "Asia/Tokyo",
        clockEnabled: () => false,
      }),
    ).toBe(HOST_CLOCK);
  });
});

describe("the clock option", () => {
  test("parses a time and host, and lists what it accepts on a bad value", () => {
    expect(parseUiArgs(["clock", "2030-01-01T09:00"])).toMatchObject({
      command: "set",
      option: "clock",
      value: "2030-01-01T09:00:00",
    });
    expect(normalizeUiValue("clock", "reset")).toBe(HOST_CLOCK);
    expect(parseUiArgs(["clock", "tomorrow"])).toMatchObject({
      error: expect.stringMatching(/host/),
    });
  });
});

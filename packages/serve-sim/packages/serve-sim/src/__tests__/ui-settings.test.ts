import { describe, expect, test } from "bun:test";
import { HOST_TIME_ZONE } from "../time-zone";
import { withTimeZoneLock } from "../time-zone-lock";
import {
  CONTENT_SIZE_CATEGORIES,
  UI_OPTIONS,
  normalizeUiValue,
  parseUiArgs,
  readTimeZone,
  writeTimeZone,
  type SimExec,
} from "../ui-settings";
import { UiInputError } from "../ui-input-error";

const UDID = "0F4E3A48-8F26-4A5D-9C7A-1B2C3D4E5F60";
const launchctl = (...args: string[]) => ["simctl", "spawn", UDID, "launchctl", ...args];
const GETENV = launchctl("getenv", "TZ");
const UNSETENV = launchctl("unsetenv", "TZ");
const setenv = (zone: string) => launchctl("setenv", "TZ", zone);
const BOOT_GETENV = ["simctl", "getenv", UDID, "TZ"];
const BOOT_GETENV_TIMEOUT = `\`xcrun simctl getenv ${UDID} TZ\` did not finish within 30 s.`;

type Scripted = Array<[argv: string[], reply: string | Error]>;

function scriptedExec(script: Scripted) {
  const calls: string[][] = [];
  const exec: SimExec = async (_file, args) => {
    calls.push(args);
    const entry = script.find(([argv]) => argv.join("\0") === args.join("\0"));
    if (!entry) throw new Error(`unexpected xcrun ${args.join(" ")}`);
    if (entry[1] instanceof Error) throw entry[1];
    return entry[1];
  };
  return { exec, calls };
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
    const { exec } = scriptedExec([[GETENV, "Asia/Tokyo"]]);
    expect(await readTimeZone(UDID, exec)).toBe("Asia/Tokyo");
  });

  test("maps an unset TZ (empty getenv output) to host", async () => {
    const { exec } = scriptedExec([
      [GETENV, ""],
      [BOOT_GETENV, ""],
    ]);
    expect(await readTimeZone(UDID, exec)).toBe(HOST_TIME_ZONE);
  });

  test("reports the TZ the simulator was booted with when launchd has none", async () => {
    const { exec } = scriptedExec([
      [GETENV, ""],
      [BOOT_GETENV, "UTC"],
    ]);
    expect(await readTimeZone(UDID, exec)).toBe("UTC");
  });

  test("surfaces simctl failures", async () => {
    const { exec } = scriptedExec([[GETENV, new Error("Invalid device: nope")]]);
    await expect(readTimeZone(UDID, exec)).rejects.toThrow(/Invalid device/);
  });

  test("maps simctl's not-found boot TZ to host", async () => {
    const { exec } = scriptedExec([
      [GETENV, ""],
      [BOOT_GETENV, new Error("'TZ' not found")],
    ]);
    expect(await readTimeZone(UDID, exec)).toBe(HOST_TIME_ZONE);
  });

  test("surfaces a failed boot TZ read instead of reporting host", async () => {
    const { exec } = scriptedExec([
      [GETENV, ""],
      [BOOT_GETENV, new Error(BOOT_GETENV_TIMEOUT)],
    ]);
    await expect(readTimeZone(UDID, exec)).rejects.toThrow(/did not finish within/);
  });
});

describe("writeTimeZone", () => {
  test("sets TZ on launchd", async () => {
    const { exec, calls } = scriptedExec([[setenv("Asia/Tokyo"), ""]]);
    await writeTimeZone(UDID, "Asia/Tokyo", exec);
    expect(calls).toEqual([setenv("Asia/Tokyo")]);
  });

  test("clears TZ for host", async () => {
    const { exec, calls } = scriptedExec([
      [GETENV, "Asia/Tokyo"],
      [UNSETENV, ""],
      [BOOT_GETENV, ""],
    ]);
    await writeTimeZone(UDID, HOST_TIME_ZONE, exec);
    expect(calls).toEqual([GETENV, UNSETENV, BOOT_GETENV]);
  });

  test("refuses host while a boot TZ remains, without changing launchd", async () => {
    const { exec, calls } = scriptedExec([
      [GETENV, ""],
      [BOOT_GETENV, "UTC"],
    ]);
    const write = writeTimeZone(UDID, HOST_TIME_ZONE, exec);
    await expect(write).rejects.toBeInstanceOf(UiInputError);
    await expect(write).rejects.toThrow(/booted with TZ=UTC.*SIMCTL_CHILD_TZ/);
    expect(calls).toEqual([GETENV, BOOT_GETENV]);
  });

  test("puts the previous zone back when host would leave a boot TZ", async () => {
    const { exec, calls } = scriptedExec([
      [GETENV, "Asia/Tokyo"],
      [UNSETENV, ""],
      [BOOT_GETENV, "UTC"],
      [setenv("Asia/Tokyo"), ""],
    ]);
    await expect(writeTimeZone(UDID, HOST_TIME_ZONE, exec)).rejects.toThrow(/TZ=UTC/);
    expect(calls).toEqual([GETENV, UNSETENV, BOOT_GETENV, setenv("Asia/Tokyo")]);
  });

  test("surfaces launchctl failures", async () => {
    const { exec } = scriptedExec([[setenv("Asia/Tokyo"), new Error("launchctl: Could not set")]]);
    await expect(writeTimeZone(UDID, "Asia/Tokyo", exec)).rejects.toThrow(/Could not set/);
  });

  test("puts the previous zone back when the boot TZ cannot be read", async () => {
    const { exec, calls } = scriptedExec([
      [GETENV, "Asia/Tokyo"],
      [UNSETENV, ""],
      [BOOT_GETENV, new Error(BOOT_GETENV_TIMEOUT)],
      [setenv("Asia/Tokyo"), ""],
    ]);
    await expect(writeTimeZone(UDID, HOST_TIME_ZONE, exec)).rejects.toThrow(
      /did not finish within/,
    );
    expect(calls).toEqual([GETENV, UNSETENV, BOOT_GETENV, setenv("Asia/Tokyo")]);
  });

  test("fails with the restore error when the previous zone cannot be put back", async () => {
    const { exec, calls } = scriptedExec([
      [GETENV, "Asia/Tokyo"],
      [UNSETENV, ""],
      [BOOT_GETENV, new Error(BOOT_GETENV_TIMEOUT)],
      [setenv("Asia/Tokyo"), new Error("launchctl: Could not set")],
    ]);
    const error = await writeTimeZone(UDID, HOST_TIME_ZONE, exec).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/could not put TZ=Asia\/Tokyo back/);
    expect(((error as Error).cause as Error).message).toBe(BOOT_GETENV_TIMEOUT);
    expect(calls).toEqual([GETENV, UNSETENV, BOOT_GETENV, setenv("Asia/Tokyo")]);
  });

  test("names the boot TZ when the previous zone cannot be put back", async () => {
    const restoreError = new Error("launchctl: Could not set");
    const { exec, calls } = scriptedExec([
      [GETENV, "Europe/Berlin"],
      [UNSETENV, ""],
      [BOOT_GETENV, "Asia/Tokyo"],
      [setenv("Europe/Berlin"), restoreError],
    ]);
    const error = await writeTimeZone(UDID, HOST_TIME_ZONE, exec).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      "The simulator was booted with TZ=Asia/Tokyo, and could not put TZ=Europe/Berlin back. " +
        "Set the zone again.",
    );
    expect((error as Error).cause).toBe(restoreError);
    expect(calls).toEqual([GETENV, UNSETENV, BOOT_GETENV, setenv("Europe/Berlin")]);
  });

  test("a held kernel lock refuses a second writer at its deadline", async () => {
    await withTimeZoneLock(UDID, async () => {
      await expect(withTimeZoneLock(UDID.toLowerCase(), async () => {}, 0)).rejects.toThrow(
        /Another time zone change.*try again/,
      );
    });
    expect(await withTimeZoneLock(UDID, async () => "released", 0)).toBe("released");
  });

  test("a refused host write does not undo a zone written while it runs", async () => {
    // A fake launchd booted with TZ=UTC. The host write stops at the boot TZ read until released.
    let tz = "Asia/Tokyo";
    let reachedBootRead!: () => void;
    const atBootRead = new Promise<void>((resolve) => (reachedBootRead = resolve));
    let releaseBootRead!: () => void;
    const bootRead = new Promise<void>((resolve) => (releaseBootRead = resolve));
    const exec: SimExec = async (_file, args) => {
      const key = args.join(" ");
      if (key === BOOT_GETENV.join(" ")) {
        reachedBootRead();
        await bootRead;
        return "UTC";
      }
      if (key === GETENV.join(" ")) return tz;
      if (key === UNSETENV.join(" ")) {
        tz = "";
        return "";
      }
      const [, , , , verb, , value] = args;
      if (verb === "setenv" && value) {
        tz = value;
        return "";
      }
      throw new Error(`unexpected xcrun ${key}`);
    };

    const host = writeTimeZone(UDID, HOST_TIME_ZONE, exec);
    await atBootRead;
    const berlin = writeTimeZone(UDID, "Europe/Berlin", exec);
    await new Promise((resolve) => setTimeout(resolve, 100));
    releaseBootRead();
    await expect(host).rejects.toBeInstanceOf(UiInputError);
    await berlin;
    expect(tz).toBe("Europe/Berlin");
  });
});

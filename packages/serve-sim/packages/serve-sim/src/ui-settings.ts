import { execFile } from "child_process";
import { randomUUID } from "crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { findBootedDevice, resolveBootedDeviceAsync, resolveDevice } from "./device";
import { debugUi } from "./debug";
import { setHardwareKeyboard } from "./native";
import { dirnameOf } from "./runtime";
import { ensureStateDir, stateDir } from "./state-paths";
import { withStateLock } from "./state-lock";
import {
  HOST_CLOCK,
  CLOCK_HOST_TIME_KEY,
  type ZoneOffset,
  clockNeedsZone,
  clockTarget,
  clockValue,
  clockInstantValue,
  normalizeClock,
} from "./clock";
import { hostZoneOffset } from "./host-zone-offset";
import {
  MAX_CLOCK_OFFSET_MS,
  clockCapabilityEnabled,
  readClockOffset,
  requireClockSession,
  setClockCapability,
  withClockLock,
  writeClockOffset,
} from "./clock-capability";
import { HOST_TIME_ZONE, HOST_TIME_ZONE_KEY, SPRINGBOARD_STALE_KEY } from "./time-zone";
import { setTimeZoneCapability, writeTimeZoneFile } from "./time-zone-capability";
import { withTimeZoneLock } from "./time-zone-lock";
import { normalizeMacTimeZone } from "./time-zone-database";
import { UiInputError } from "./ui-input-error";

// Bun's bundler inlines a bare `__dirname` as the build machine's source
// directory; shadow it with the runtime location so the published bundle
// finds dist/simax next to itself (same pattern as index.ts).
const __dirname = dirnameOf(import.meta.url);

// ─── Option catalogue ───
//
// Simulator-wide options surfaced in the sidebar, mirroring the Xcode Devices
// app. Three (`appearance`, `increase-contrast`, `text-size`) ride on
// `simctl ui`; the rest have no simctl verb, so they go through the
// sim-ax-settings helper spawned inside the simulator (see
// Sources/SimAXSettings), which drives the same private libAccessibility /
// MediaAccessibility setters the Devices app uses.

export const CONTENT_SIZE_CATEGORIES = [
  "extra-small",
  "small",
  "medium",
  "large",
  "extra-large",
  "extra-extra-large",
  "extra-extra-extra-large",
  "accessibility-medium",
  "accessibility-large",
  "accessibility-extra-large",
  "accessibility-extra-extra-large",
  "accessibility-extra-extra-extra-large",
] as const;

export const COLOR_FILTERS = [
  "none",
  "grayscale",
  "red-green",
  "green-red",
  "blue-yellow",
] as const;

const COLOR_FILTER_ALIASES: Record<string, string> = {
  protanopia: "red-green",
  deuteranopia: "green-red",
  tritanopia: "blue-yellow",
};

const TOGGLE_VALUES = ["on", "off"] as const;

const ON_SYNONYMS = new Set(["on", "true", "enabled", "1", "yes"]);
const OFF_SYNONYMS = new Set(["off", "false", "disabled", "0", "no"]);

interface UiOptionSpec {
  /**
   * `simctl ui` subcommand, "ax" for the in-sim helper, "device" for a
   * host-side CoreSimulator device setting driven through the native addon,
   * "tz" for launchd's TZ, or "clock" for the clock capability.
   */
  via: "appearance" | "increase_contrast" | "content_size" | "ax" | "device" | "tz" | "clock";
  /** Closed value set; open-ended options carry `normalize` and `accepted` instead. */
  values?: readonly string[];
  /** Extra accepted set-values that aren't reported by `get` (text-size). */
  extraValues?: readonly string[];
  aliases?: Record<string, string>;
  toggle?: boolean;
  /** Reported value before anything is set (device-backed options only). */
  default?: string;
  normalize?: (value: string) => string | null;
  accepted?: string;
}

export const UI_OPTIONS: Record<string, UiOptionSpec> = {
  appearance: { via: "appearance", values: ["light", "dark"] },
  "liquid-glass": { via: "ax", values: ["clear", "tinted"] },
  "color-filter": { via: "ax", values: COLOR_FILTERS, aliases: COLOR_FILTER_ALIASES },
  "text-size": {
    via: "content_size",
    values: CONTENT_SIZE_CATEGORIES,
    extraValues: ["increment", "decrement"],
  },
  "reduce-motion": { via: "ax", values: TOGGLE_VALUES, toggle: true },
  "increase-contrast": { via: "increase_contrast", values: TOGGLE_VALUES, toggle: true },
  "show-borders": { via: "ax", values: TOGGLE_VALUES, toggle: true },
  "reduce-transparency": { via: "ax", values: TOGGLE_VALUES, toggle: true },
  voiceover: { via: "ax", values: TOGGLE_VALUES, toggle: true },
  "hardware-keyboard": { via: "device", values: TOGGLE_VALUES, toggle: true, default: "on" },
  "time-zone": {
    via: "tz",
    normalize: normalizeMacTimeZone,
    accepted: "host | UTC | any IANA zone, e.g. Europe/Berlin",
  },
  clock: {
    via: "clock",
    normalize: normalizeClock,
    accepted:
      "host | a date and time, e.g. 2030-01-01T09:00 (simulator's zone) or 2030-01-01T09:00Z",
  },
};

function deviceOptionStateFile(udid: string): string {
  return join(stateDir(), `ui-${encodeURIComponent(udid)}.json`);
}

interface DeviceOptionState {
  bootSession: string;
  revision: string;
  values: Record<string, string>;
}

const deviceBootSessions = new Map<string, string>();

function readDeviceOptionState(udid: string): DeviceOptionState | null {
  try {
    const state = JSON.parse(
      readFileSync(deviceOptionStateFile(udid), "utf8"),
    ) as Partial<DeviceOptionState>;
    if (
      typeof state.bootSession !== "string" ||
      typeof state.revision !== "string" ||
      !state.values ||
      typeof state.values !== "object"
    )
      return null;
    return { bootSession: state.bootSession, revision: state.revision, values: state.values };
  } catch {
    return null;
  }
}

function writeDeviceOptionState(
  udid: string,
  bootSession: string,
  option: string,
  value: string,
): string {
  const file = deviceOptionStateFile(udid);
  const temporary = `${file}.${process.pid}.tmp`;
  const current = readDeviceOptionState(udid);
  const values = current?.bootSession === bootSession ? current.values : {};
  const revision = randomUUID();
  writeFileSync(
    temporary,
    JSON.stringify({ bootSession, revision, values: { ...values, [option]: value } }),
    { mode: 0o600 },
  );
  renameSync(temporary, file);
  return revision;
}

function withDeviceOptionStateLock<T>(udid: string, fn: () => Promise<T>): Promise<T> {
  const path = join(ensureStateDir(), `ui-${encodeURIComponent(udid)}.lock`);
  return withStateLock(
    path,
    10_000,
    () =>
      new Error(
        `Timed out waiting to update simulator UI settings for ${udid}. Another serve-sim command is holding ${path}. ` +
          "Wait for it to finish, or remove that file if nothing is running.",
      ),
    fn,
  );
}

async function deviceBootSession(udid: string, refresh = false): Promise<string> {
  if (!refresh) {
    const cached = deviceBootSessions.get(udid);
    if (cached) return cached;
  }
  const started = Date.now();
  // simctl spawn can stall on a loaded host; fail with a clear error rather than wait forever.
  const bootSession = await run(
    "xcrun",
    ["simctl", "spawn", udid, "launchctl", "managerpid"],
    SIMCTL_TIMEOUT_MS,
  );
  debugUi("boot session of %s read in %d ms", udid, Date.now() - started);
  if (!/^\d+$/.test(bootSession)) {
    throw new Error(
      `Could not identify the boot session for simulator ${udid}. Make sure it is booted and try again.`,
    );
  }
  deviceBootSessions.set(udid, bootSession);
  return bootSession;
}

async function currentDeviceOptionState(
  udid: string,
  refresh = false,
): Promise<DeviceOptionState | null> {
  const state = readDeviceOptionState(udid);
  if (!state) return null;
  const bootSession = await deviceBootSession(udid, refresh).catch(() => null);
  if (!bootSession) return null;
  if (state.bootSession === bootSession) return state;
  return null;
}

export async function refreshDeviceOptionState(udid: string): Promise<void> {
  await currentDeviceOptionState(udid, true);
}

/**
 * Map a user-supplied value onto its canonical form for the option, or null
 * when the value isn't valid. Toggles accept the usual on/off synonyms.
 */
export function normalizeUiValue(option: string, value: string): string | null {
  const spec = Object.hasOwn(UI_OPTIONS, option) ? UI_OPTIONS[option] : undefined;
  if (!spec) return null;
  if (spec.normalize) return spec.normalize(value);
  const v = value.toLowerCase();
  if (spec.toggle) {
    if (ON_SYNONYMS.has(v)) return "on";
    if (OFF_SYNONYMS.has(v)) return "off";
    return null;
  }
  const aliased = spec.aliases?.[v] ?? v;
  if (spec.values?.includes(aliased)) return aliased;
  if (spec.extraValues?.includes(aliased)) return aliased;
  return null;
}

export interface UiArgs {
  command: "status" | "get" | "set";
  option?: string;
  value?: string;
  device?: string;
  json: boolean;
  error?: string;
}

export function parseUiArgs(args: string[]): UiArgs {
  const rest: string[] = [];
  let device: string | undefined;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-d" || a === "--device") {
      if (i + 1 >= args.length) {
        return { command: "get", json, error: `${a} requires a value` };
      }
      device = args[++i];
    } else if (a === "--json") json = true;
    else rest.push(a);
  }

  if (rest.length === 0 || rest[0] === "status") {
    return { command: "status", json, ...(device ? { device } : {}) };
  }

  const option = rest[0]!.toLowerCase();
  if (!Object.hasOwn(UI_OPTIONS, option)) {
    return { command: "get", json, error: `unknown option: ${option}` };
  }
  if (rest.length === 1) {
    return { command: "get", option, json, ...(device ? { device } : {}) };
  }
  const value = normalizeUiValue(option, rest[1]!);
  if (value === null) {
    const spec = UI_OPTIONS[option]!;
    const accepted =
      spec.accepted ?? [...(spec.values ?? []), ...(spec.extraValues ?? [])].join("|");
    return {
      command: "set",
      option,
      json,
      error: `invalid value for ${option}: ${rest[1]} (accepted: ${accepted})`,
    };
  }
  return { command: "set", option, value, json, ...(device ? { device } : {}) };
}

// ─── In-sim helper binary ───

export function locateAxSettingsTool(): string | null {
  const candidates = [
    join(__dirname, "..", "dist", "simax", "serve-sim-ax-settings"),
    join(__dirname, "simax", "serve-sim-ax-settings"),
  ];
  for (const p of candidates) if (existsSync(p)) return resolve(p);
  return null;
}

// One-time build is memoized as a promise so concurrent in-server callers
// share a single clang invocation instead of racing.
let axToolPromise: Promise<string> | null = null;

function axSettingsTool(): Promise<string> {
  axToolPromise ??= (async () => {
    const located = locateAxSettingsTool();
    if (located) return located;
    const buildScript = join(__dirname, "..", "Sources", "SimAXSettings", "build.sh");
    if (!existsSync(buildScript)) {
      throw new Error(
        "sim-ax-settings binary not found — this build of serve-sim does not " +
          "include the simulator settings helper. Reinstall from a recent release.",
      );
    }
    console.error("[serve-sim] building sim-ax-settings (one-time)…");
    await run("bash", [buildScript]);
    const out = locateAxSettingsTool();
    if (!out) throw new Error("Build succeeded but sim-ax-settings not found.");
    return out;
  })();
  axToolPromise.catch(() => {
    axToolPromise = null;
  });
  return axToolPromise;
}

// ─── Backends ───
// Async throughout: these also run inside the preview server's event loop
// (the sidebar drives them through the control socket), where a blocking
// execFileSync would stall every stream the server is carrying.

// A loaded iOS 27 CI host took 10.9 s for `launchctl managerpid`; leave room for that.
const SIMCTL_TIMEOUT_MS = 30_000;

function run(file: string, args: string[], timeout = 0): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { encoding: "utf-8", maxBuffer: 4 * 1024 * 1024, timeout },
      (err, stdout, stderr) => {
        if (err?.killed && timeout > 0) {
          reject(
            new Error(
              `\`${file} ${args.join(" ")}\` did not finish within ${timeout / 1000} s. Check that the simulator is booted and responding, then try again.`,
            ),
          );
        } else if (err) reject(new Error(String(stderr).trim() || err.message));
        else resolve(String(stdout).trim());
      },
    );
  });
}

function simctlUi(udid: string, subcommand: string, value?: string): Promise<string> {
  const args = ["simctl", "ui", udid, subcommand];
  if (value !== undefined) args.push(value);
  return run("xcrun", args, SIMCTL_TIMEOUT_MS);
}

async function axRun(udid: string, ...args: string[]): Promise<string> {
  const tool = await axSettingsTool();
  return run("xcrun", ["simctl", "spawn", udid, tool, ...args], SIMCTL_TIMEOUT_MS);
}

// ─── Time zone ───
// The simulator has no zone setting of its own: it uses the Mac's zone unless
// TZ is set. The capability switches running apps while a session owns the device;
// TZ on launchd_sim reaches processes started later. SpringBoard's clock waits for a restart.

/** `(file, args) => stdout`; injectable so the launchd flow is unit-testable. */
export type SimExec = (file: string, args: string[]) => Promise<string>;

const runSimctl: SimExec = (file, args) => run(file, args, SIMCTL_TIMEOUT_MS);

function launchctl(udid: string, args: string[], exec: SimExec): Promise<string> {
  return exec("xcrun", ["simctl", "spawn", udid, "launchctl", ...args]);
}

/**
 * The TZ the simulator was booted with (`SIMCTL_CHILD_TZ`), or "". Apps inherit it while
 * `launchctl getenv` is empty, and `launchctl unsetenv` does not clear it.
 */
async function bootTimeZone(udid: string, exec: SimExec): Promise<string> {
  // @ref LLP 0011#additional-boot-dylibs — Boot inheritance can survive an empty launchctl environment.
  try {
    return await exec("xcrun", ["simctl", "getenv", udid, "TZ"]);
  } catch (error) {
    // simctl says `'TZ' not found` for an unset name; any other failure is a failed read.
    if (error instanceof Error && error.message.includes("'TZ' not found")) return "";
    throw error;
  }
}

/** `launchctl getenv` prints an empty line for an unset variable. */
export async function readTimeZone(udid: string, exec: SimExec = runSimctl): Promise<string> {
  return (
    (await launchctl(udid, ["getenv", "TZ"], exec)) ||
    (await bootTimeZone(udid, exec)) ||
    HOST_TIME_ZONE
  );
}

/** `host` is refused while a boot TZ remains or cannot be read; the caller puts its previous zone back. */
async function setLaunchdTimeZone(udid: string, zone: string, exec: SimExec): Promise<void> {
  if (zone !== HOST_TIME_ZONE) {
    await launchctl(udid, ["setenv", "TZ", zone], exec);
    return;
  }
  await launchctl(udid, ["unsetenv", "TZ"], exec);
  const boot = await bootTimeZone(udid, exec);
  if (boot) {
    throw new UiInputError(
      `The simulator was booted with TZ=${boot}, so it cannot follow the Mac's zone. ` +
        "Reboot it without SIMCTL_CHILD_TZ, or set another zone.",
    );
  }
}

// SpringBoard reads TZ only when it starts. The record names the zones it may have started with
// and its pid; a restart from anywhere (the host action, a reboot) gives a new pid and ends the
// record.

interface SpringBoardZone {
  /** The zones SpringBoard may have inherited. */
  zones: string[];
  /** null when no pid could be read: no read can show a restart until a change adds a pid. */
  pid: number | null;
}

function springBoardZoneFile(udid: string): string {
  return join(stateDir(), `springboard-time-zone-${encodeURIComponent(udid)}.json`);
}

function readSpringBoardZone(udid: string): SpringBoardZone | null {
  try {
    const record = JSON.parse(readFileSync(springBoardZoneFile(udid), "utf8")) as SpringBoardZone;
    return Array.isArray(record.zones) &&
      record.zones.every((zone) => typeof zone === "string") &&
      (typeof record.pid === "number" || record.pid === null)
      ? record
      : null;
  } catch {
    return null;
  }
}

/** SpringBoard's pid, or null when it is not running. Throws when launchctl cannot be read. */
async function springBoardPid(udid: string, exec: SimExec): Promise<number | null> {
  let out: string;
  try {
    out = await launchctl(udid, ["print", "system/com.apple.SpringBoard"], exec);
  } catch (error) {
    // launchd has no SpringBoard job, so it is not running; any other failure is a failed read.
    if (error instanceof Error && /Could not find service/.test(error.message)) return null;
    throw error;
  }
  const match = /^\s*pid = (\d+)\s*$/m.exec(out);
  return match ? Number(match[1]) : null;
}

function saveSpringBoardZone(udid: string, record: SpringBoardZone): void {
  const file = springBoardZoneFile(udid);
  ensureStateDir();
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(record));
  renameSync(temporary, file);
}

/** A restarted SpringBoard shows launchd's zone, so the springboard.restart action ends the record. */
export function clearSpringBoardZone(udid: string): void {
  rmSync(springBoardZoneFile(udid), { force: true });
}

/**
 * Keeps the zones SpringBoard may have inherited during the write or its rollback.
 * `before` is SpringBoard's pid before launchd's TZ changed: null when it was not running,
 * undefined when the read failed. A false warning, which a restart clears, is better than a
 * hidden one.
 */
async function recordSpringBoardZone(
  udid: string,
  previous: string,
  attempted: string,
  current: string | undefined,
  before: number | null | undefined,
  exec: SimExec,
): Promise<void> {
  const record = readSpringBoardZone(udid);
  const after = await springBoardPid(udid, exec).catch(() => undefined);
  if (after === null) {
    clearSpringBoardZone(udid);
    return;
  }
  const zones = new Set([previous]);
  if (before !== undefined && after !== undefined && before !== after) {
    // This process started during the transaction, so it could have inherited either zone.
    zones.add(attempted);
  } else {
    if (record && (record.pid === null || before === undefined || record.pid === before)) {
      if (record.pid !== null && before === record.pid) zones.delete(previous);
      for (const zone of record.zones) zones.add(zone);
    }
    // A failed observation cannot rule out a start while the attempted zone was in effect.
    if (before === undefined || after === undefined) {
      zones.add(previous);
      zones.add(attempted);
    }
  }
  keepSpringBoardZones(udid, [...zones], current, after ?? null);
}

/** SpringBoard shows one of `zones`, so only a new zone equal to each of them ends the record. */
function keepSpringBoardZones(
  udid: string,
  zones: string[],
  zone: string | undefined,
  pid: number | null,
): void {
  if (zones.every((shown) => shown === zone)) clearSpringBoardZone(udid);
  else saveSpringBoardZone(udid, { zones, pid });
}

export async function springBoardTimeZoneStale(
  udid: string,
  exec: SimExec = runSimctl,
): Promise<"yes" | "no"> {
  const record = readSpringBoardZone(udid);
  if (!record) return "no";
  // A running SpringBoard cannot show that it restarted since a record with no pid.
  if (record.pid === null) return "yes";
  const pid = await springBoardPid(udid, exec).catch(() => undefined);
  return pid === undefined || pid === record.pid ? "yes" : "no";
}

export interface TimeZoneDeps {
  exec?: SimExec;
  writeZoneFile?: (udid: string, zone: string) => void;
  setCapability?: (udid: string, enabled: boolean) => Promise<void>;
}

/**
 * TZ goes first: an app that starts between the two steps gets the new zone from launchd, and its
 * dylib skips the older file. The file then switches loaded dylibs; `host` writes it too,
 * so the session's apps can pick up the reset even if they have yet to load the dylib.
 * A failure restores the previous zone in the same order. When launchd's TZ cannot be
 * restored, the zone file is left as it is, because launchd may still have the new zone.
 */
export async function writeTimeZone(
  udid: string,
  zone: string,
  {
    exec = runSimctl,
    writeZoneFile = writeTimeZoneFile,
    setCapability = setTimeZoneCapability,
  }: TimeZoneDeps = {},
): Promise<void> {
  await withTimeZoneLock(udid, async () => {
    const previous = await readTimeZone(udid, exec);
    const before = await springBoardPid(udid, exec).catch(() => undefined);
    try {
      await setLaunchdTimeZone(udid, zone, exec);
      writeZoneFile(udid, zone);
      await setCapability(udid, true);
    } catch (e) {
      try {
        // `host` was read with no boot TZ, so putting it back reads none again.
        if (previous === HOST_TIME_ZONE) await launchctl(udid, ["unsetenv", "TZ"], exec);
        else await setLaunchdTimeZone(udid, previous, exec);
      } catch (rollback) {
        // launchd may keep the new zone, so SpringBoard's record is kept as after a change.
        await recordSpringBoardZone(udid, previous, zone, undefined, before, exec).catch(() => {});
        const message = (error: unknown) =>
          error instanceof Error ? error.message : String(error);
        throw new AggregateError(
          [e, rollback],
          `Could not set the time zone to ${zone} or put ${previous} back, so the simulator ` +
            `may keep ${zone}.\n${message(e)}\n${message(rollback)}`,
        );
      }
      try {
        writeZoneFile(udid, previous);
      } catch {}
      await recordSpringBoardZone(udid, previous, zone, previous, before, exec).catch(() => {});
      throw e;
    }
    // Only the stale-clock warning depends on it, so a failure here does not fail the change.
    await recordSpringBoardZone(udid, previous, zone, zone, before, exec).catch(() => {});
  });
}

// ─── Clock ───
// Nothing outside an app shifts the simulator's clock: the clock capability's dylib shifts
// each app's wall clock by an offset, so the chosen time keeps ticking.

export interface ClockDeps {
  now?: () => number;
  readZone?: (udid: string) => Promise<string>;
  hostZone?: () => string;
  /** Offsets in the Mac's tz database, which the simulator reads. */
  zoneOffset?: ZoneOffset;
  readOffset?: (udid: string) => number;
  clockEnabled?: (udid: string) => boolean | Promise<boolean>;
  /** Throws when no live session owns the device. */
  requireSession?: (udid: string) => Promise<void>;
  writeOffset?: (udid: string, offsetMs: number) => void;
  setCapability?: (udid: string, enabled: boolean) => Promise<void>;
}

const macZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** The zone the simulator's clock shows: its own, or the Mac's, which serve-sim runs in. */
async function simulatorZone(
  udid: string,
  readZone: (udid: string) => Promise<string>,
  hostZone: () => string,
): Promise<string> {
  const zone = await readZone(udid);
  return zone === HOST_TIME_ZONE ? hostZone() : zone;
}

export async function readClock(
  udid: string,
  {
    readOffset = readClockOffset,
    now = Date.now,
    readZone = readTimeZone,
    hostZone = macZone,
    zoneOffset = hostZoneOffset,
    clockEnabled = clockCapabilityEnabled,
  }: ClockDeps = {},
): Promise<string> {
  const offset = readOffset(udid);
  if (offset === 0 || !(await clockEnabled(udid))) return HOST_CLOCK;
  const at = now();
  try {
    return await clockValue(offset, at, await simulatorZone(udid, readZone, hostZone), zoneOffset);
  } catch {
    // Still a time, so it can be reset: UTC when the zone cannot be read or is not one.
    return clockValue(offset, at, "UTC");
  }
}

/**
 * Milliseconds since 1970 of a time, or a UiInputError for one that cannot be set. A time
 * without a zone is read under the zone lock, so a zone write that may still roll back is not
 * used. That lock is released before the clock lock is taken, so no write holds both.
 */
async function clockWriteTarget(
  udid: string,
  value: string,
  readZone: (udid: string) => Promise<string>,
  hostZone: () => string,
  zoneOffset: ZoneOffset,
): Promise<number> {
  if (!clockNeedsZone(value)) {
    return validClockTarget(value, await clockTarget(value, "UTC", zoneOffset), "UTC");
  }
  return withTimeZoneLock(udid, async () => {
    const setting = await readZone(udid);
    const zone = setting === HOST_TIME_ZONE ? hostZone() : setting;
    // Name the setting the caller chose: with `host`, that is the host's zone, not the name it
    // resolves to.
    const where = setting === HOST_TIME_ZONE ? "the host's zone" : zone;
    return validClockTarget(value, await clockTarget(value, zone, zoneOffset), where);
  });
}

function validClockTarget(value: string, target: number | null, where: string): number {
  if (target === null) {
    throw new UiInputError(
      `${value} does not exist in ${where}: daylight saving time skips it. Choose another time.`,
    );
  }
  if (target < 0) throw new UiInputError(`${value} is before 1970; choose a later time.`);
  return target;
}

/**
 * The offset goes first, so a dylib that loads when the capability turns on finds its directory;
 * a time with no session that owns the device writes nothing, and a failed capability change
 * restores the previous offset. `host` writes no offset before it
 * disables the capability, because a loaded dylib stays loaded.
 */
export async function writeClock(
  udid: string,
  value: string,
  {
    now = Date.now,
    readZone = readTimeZone,
    hostZone = macZone,
    zoneOffset = hostZoneOffset,
    readOffset = readClockOffset,
    requireSession = requireClockSession,
    writeOffset = writeClockOffset,
    setCapability = setClockCapability,
  }: ClockDeps = {},
): Promise<void> {
  const target =
    value === HOST_CLOCK ? 0 : await clockWriteTarget(udid, value, readZone, hostZone, zoneOffset);
  await withClockLock(udid, async () => {
    if (value === HOST_CLOCK) {
      const previous = readOffset(udid);
      writeOffset(udid, 0);
      try {
        await setCapability(udid, false);
      } catch (e) {
        try {
          writeOffset(udid, previous);
        } catch {}
        throw e;
      }
      return;
    }
    const offset = Math.round(target - now());
    if (Math.abs(offset) > MAX_CLOCK_OFFSET_MS) {
      throw new UiInputError(`${value} is more than about 200 years away; choose a closer time.`);
    }
    await requireSession(udid);
    const previous = readOffset(udid);
    writeOffset(udid, offset);
    try {
      await setCapability(udid, true);
    } catch (e) {
      try {
        writeOffset(udid, previous);
      } catch {}
      throw e;
    }
  });
}

function toToggle(simctlValue: string): string {
  return simctlValue === "enabled" ? "on" : "off";
}

function fromToggle(value: string): string {
  return value === "on" ? "enabled" : "disabled";
}

export async function getUiOption(udid: string, option: string): Promise<string> {
  const spec = Object.hasOwn(UI_OPTIONS, option) ? UI_OPTIONS[option] : undefined;
  if (!spec) throw new Error(`unknown option: ${option}`);
  if (spec.via === "device") {
    return (await currentDeviceOptionState(udid))?.values[option] ?? spec.default ?? "off";
  }
  if (spec.via === "ax") return axRun(udid, "get", option);
  if (spec.via === "tz") return readTimeZone(udid);
  if (spec.via === "clock") return readClock(udid);
  // simctl's casing is inconsistent (`content_size` prints "Small" but
  // "large") — values are canonically lowercase everywhere here.
  const raw = (await simctlUi(udid, spec.via)).toLowerCase();
  return spec.toggle ? toToggle(raw) : raw;
}

async function applyDeviceUiOption(udid: string, option: string, value: string): Promise<void> {
  const started = Date.now();
  const changed =
    option !== "hardware-keyboard" || (await setHardwareKeyboard(udid, value === "on"));
  debugUi("CoreSimulator set %s to %s on %s in %d ms", option, value, udid, Date.now() - started);
  if (!changed) {
    throw new Error(
      `Could not turn the hardware keyboard ${value} because CoreSimulator rejected the change. ` +
        "Make sure the simulator is booted, then try again.",
    );
  }
}

export async function setUiOption(
  udid: string,
  option: string,
  value: string,
): Promise<string | undefined> {
  const spec = Object.hasOwn(UI_OPTIONS, option) ? UI_OPTIONS[option] : undefined;
  if (!spec) throw new Error(`unknown option: ${option}`);
  if (spec.via === "device") {
    return withDeviceOptionStateLock(udid, async () => {
      const bootSession = await deviceBootSession(udid, true);
      return applyAndSaveDeviceUiOption(udid, bootSession, option, value);
    });
  }
  if (spec.via === "ax") {
    await axRun(udid, "set", option, value);
    return;
  }
  if (spec.via === "tz") {
    await writeTimeZone(udid, value);
    return;
  }
  if (spec.via === "clock") {
    await writeClock(udid, value);
    return;
  }
  await simctlUi(udid, spec.via, spec.toggle ? fromToggle(value) : value);
}

async function applyAndSaveDeviceUiOption(
  udid: string,
  bootSession: string,
  option: string,
  value: string,
): Promise<string> {
  const current = readDeviceOptionState(udid);
  const previous = current?.bootSession === bootSession ? current.values[option] : undefined;
  await applyDeviceUiOption(udid, option, value);
  try {
    return writeDeviceOptionState(udid, bootSession, option, value);
  } catch (error) {
    if (previous === undefined) {
      throw new Error(
        `Could not save ${option} for simulator ${udid}; its previous value is unknown and cannot be restored. ` +
          "Check that the state directory is writable, then explicitly set the option again.",
        { cause: error },
      );
    }
    try {
      await applyDeviceUiOption(udid, option, previous);
    } catch (rollbackError) {
      throw new AggregateError(
        [error, rollbackError],
        `Could not save or restore ${option} for simulator ${udid}. ` +
          "Check that the state directory is writable, then explicitly set the option again.",
      );
    }
    throw error;
  }
}

export async function setUiOptionIfRevision(
  udid: string,
  option: string,
  value: string,
  expectedRevision: string,
): Promise<string | null> {
  const spec = Object.hasOwn(UI_OPTIONS, option) ? UI_OPTIONS[option] : undefined;
  if (!spec) throw new Error(`unknown option: ${option}`);
  if (spec.via !== "device") throw new Error(`${option} does not support conditional updates`);
  return withDeviceOptionStateLock(udid, async () => {
    const bootSession = await deviceBootSession(udid, true);
    const current = readDeviceOptionState(udid);
    if (current?.bootSession !== bootSession || current.revision !== expectedRevision) return null;
    return applyAndSaveDeviceUiOption(udid, bootSession, option, value);
  });
}

export async function getUiStatus(udid: string): Promise<Record<string, string>> {
  // One ax-tool spawn covers all its settings; the non-ax reads (simctl- and
  // device-backed) fan out in parallel alongside it. The ax helper is an
  // iOS-simulator Mach-O, so on watchOS / tvOS / visionOS the spawn aborts in
  // dyld — degrade those options to "unsupported" instead of failing the whole
  // panel. (The web UI also gates the panel on the device runtime, so this is
  // the backstop for direct callers.)
  const nonAxOptions = Object.entries(UI_OPTIONS).filter(([, spec]) => spec.via !== "ax");
  const [axStatus, stale, ...nonAxValues] = await Promise.all([
    axRun(udid, "status")
      .then((out) => JSON.parse(out) as Record<string, string>)
      .catch(() => ({}) as Record<string, string>),
    springBoardTimeZoneStale(udid),
    ...nonAxOptions.map(([option]) => getUiOption(udid, option).catch(() => "unsupported")),
  ]);
  // Read-only metadata: keep the host setting distinct from its resolved zone for browser DST.
  const status: Record<string, string> = {
    [HOST_TIME_ZONE_KEY]: macZone(),
    [SPRINGBOARD_STALE_KEY]: stale,
  };
  for (const [option, spec] of Object.entries(UI_OPTIONS)) {
    if (spec.via === "ax") status[option] = axStatus[option] ?? "unsupported";
  }
  nonAxOptions.forEach(([option], i) => {
    status[option] = nonAxValues[i]!;
  });
  // @ref LLP 0003#simulator-settings-and-device-actions — The host-default picker uses the Mac's rules.
  // The browser may have older tz rules: seed an unshifted picker from the same Mac rules as
  // clock writes. Reuse the zone already read above; a failed read leaves the picker empty.
  status[CLOCK_HOST_TIME_KEY] = "unsupported";
  try {
    const zone =
      status["time-zone"] === HOST_TIME_ZONE ? status[HOST_TIME_ZONE_KEY]! : status["time-zone"]!;
    status[CLOCK_HOST_TIME_KEY] = await clockInstantValue(Date.now(), zone, hostZoneOffset);
  } catch {}
  return status;
}

/** The read-only metadata `getUiStatus` reports beside the options. */
export const UI_STATUS_METADATA_KEYS = [
  HOST_TIME_ZONE_KEY,
  SPRINGBOARD_STALE_KEY,
  CLOCK_HOST_TIME_KEY,
] as const;

// ─── CLI entry (`serve-sim ui …`) ───

/** The text `ui status` lists the options only; `--json` also carries the read-only metadata. */
export function uiStatusTable(status: Record<string, string>): string[] {
  return Object.entries(status)
    .filter(([option]) => Object.hasOwn(UI_OPTIONS, option))
    .map(([option, value]) => `${option.padEnd(20)} ${value}`);
}

const USAGE = `Usage: serve-sim ui [status] [--json] [-d udid]
       serve-sim ui <option> [-d udid]            Print the current value
       serve-sim ui <option> <value> [-d udid]    Change the value

Simulator-wide UI options:
  appearance           light | dark
  liquid-glass         clear | tinted
  color-filter         none | grayscale | red-green | green-red | blue-yellow
                       (protanopia/deuteranopia/tritanopia aliases accepted)
  text-size            ${CONTENT_SIZE_CATEGORIES.slice(0, 4).join(" | ")} | …
                       (12 content-size categories, or increment | decrement)
  reduce-motion        on | off
  increase-contrast    on | off
  show-borders         on | off
  reduce-transparency  on | off
  voiceover            on | off
  hardware-keyboard    on | off
  time-zone            host | UTC | <IANA zone, e.g. Europe/Berlin>
                       (running apps switch while a serve-sim session owns the device; a reboot returns to the host zone)
  clock                host | <date and time, e.g. 2030-01-01T09:00 or 2030-01-01T09:00Z>
                       (needs a serve-sim session that owns the device; a time without a zone is the simulator's;
                       the time keeps ticking; the status bar clock keeps the Mac's time)`;

export async function uiSettings(args: string[]): Promise<void> {
  if (args.includes("-h") || args.includes("--help")) {
    console.log(USAGE);
    return;
  }
  const parsed = parseUiArgs(args);
  if (parsed.error) {
    console.error(parsed.error);
    console.error(USAGE);
    process.exit(1);
  }

  // The message only: an uncaught error would print a line of the bundle instead.
  try {
    const needsBootedDevice = parsed.option === "time-zone" || parsed.option === "clock";
    const udid = parsed.device
      ? needsBootedDevice
        ? await resolveBootedDeviceAsync(parsed.device)
        : resolveDevice(parsed.device)
      : findBootedDevice();
    if (!udid) throw new UiInputError("No booted simulator found. Boot one or pass -d <udid>.");
    await runUiCommand(udid, parsed);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

async function runUiCommand(udid: string, parsed: UiArgs): Promise<void> {
  if (parsed.command === "status") {
    const status = await getUiStatus(udid);
    if (parsed.json) {
      console.log(JSON.stringify(status));
    } else {
      for (const line of uiStatusTable(status)) console.log(line);
    }
    return;
  }

  if (parsed.command === "get") {
    console.log(await getUiOption(udid, parsed.option!));
    return;
  }

  await setUiOption(udid, parsed.option!, parsed.value!);
}

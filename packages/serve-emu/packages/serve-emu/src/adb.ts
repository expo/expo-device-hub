import { spawn } from "node:child_process";
import { isEmulatorSerial } from "./device-capabilities.ts";
import { execBuffer, execText, type ExecLane, type ExecResult } from "./exec.ts";
import {
  parseNetworkBandwidthRequest,
  type NetworkBandwidthRequest,
  type OrientationMode,
  type OrientationStatus as ContractOrientationStatus,
  type ScreenOrientation,
} from "./shared/api-contracts.ts";

const ADB_QUERY_TIMEOUT_MS = 2_000;
const ADB_MUTATION_TIMEOUT_MS = 5_000;
const ADB_SCREENSHOT_TIMEOUT_MS = 8_000;
const EMU_CONSOLE_TIMEOUT_MS = 5_000;

export type Device = { serial: string; state: string };
export type NightMode = "auto" | "dark" | "light";
/** The contract's status; this server always reports `pose`. */
export type OrientationStatus = ContractOrientationStatus & { pose: ScreenOrientation | null };
export type FontScaleStatus = {
  scale: number;
  raw: string;
};
export type NightModeStatus = {
  mode: NightMode | "unknown";
  raw: string;
};
export type NetworkRadioStatus = "enabled" | "disabled" | "unknown";
export type NetworkStatus = {
  enabled: boolean | null;
  wifi: NetworkRadioStatus;
  mobileData: NetworkRadioStatus;
  raw: {
    wifi: string;
    mobileData: string;
  };
};
export type NetworkBandwidthStatus = {
  downKbps: number | null;
  upKbps: number | null;
  raw: string;
};

export type ReduceMotionStatus = {
  enabled: boolean;
  raw: {
    transition: string;
    window: string;
    animator: string;
  };
};
export type HighTextContrastStatus = {
  enabled: boolean;
  raw: string;
};
export type FontWeightStatus = {
  enabled: boolean;
  raw: string;
};
export type SoftwareKeyboardStatus = {
  enabled: boolean;
  raw: string;
  /** False when no physical keyboard is attached, which makes the setting inert. */
  hardwareKeyboard: boolean;
};
export type DisplayDensityStatus = {
  /** The override density as a ratio of the device's own physical density. */
  scale: number;
  /** The smallest-width dp the override produces, the `swNNNdp` resource qualifier. */
  widthDp: number;
  raw: string;
};

function execFailed(result: ExecResult<string | Buffer>): boolean {
  return result.status !== 0 || result.error !== null;
}

function execFailure(result: ExecResult<string | Buffer>): string {
  const stdout = typeof result.stdout === "string" ? result.stdout.trim() : "";
  return result.stderr.trim() || result.error?.message || stdout || "unknown error";
}

export async function listAllDevices(runExec: typeof execText = execText): Promise<Device[]> {
  const r = await runExec("adb", ["devices"], { timeout: ADB_QUERY_TIMEOUT_MS });
  if (execFailed(r)) throw new Error(`adb devices failed: ${execFailure(r)}`);
  return r.stdout
    .split("\n")
    .slice(1)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [serial, state] = l.split(/\s+/);
      return { serial, state };
    });
}

export async function listDevices(runExec: typeof execText = execText): Promise<Device[]> {
  return (await listAllDevices(runExec)).filter((d) => d.state === "device");
}

export async function pickDevice(
  explicit?: string,
  runExec: typeof execText = execText,
): Promise<string> {
  if (explicit) return explicit;
  const devices = await listDevices(runExec);
  if (devices.length === 0)
    throw new Error("No booted Android device found. Start an emulator or attach a device.");
  if (devices.length > 1)
    throw new Error(
      `Multiple devices online (${devices.map((d) => d.serial).join(", ")}). Pass -s <serial>.`,
    );
  return devices[0].serial;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

export async function screencapPng(
  serial: string,
  runExec: typeof execBuffer = execBuffer,
): Promise<Buffer> {
  const capture = async (display: string[]) => {
    const r = await runExec("adb", ["-s", serial, "exec-out", "screencap", ...display, "-p"], {
      maxBuffer: 64 * 1024 * 1024,
      timeout: ADB_SCREENSHOT_TIMEOUT_MS,
    });
    if (execFailed(r)) throw new Error(`screencap failed: ${execFailure(r)}`);
    return r.stdout;
  };
  const shot = await capture([]);
  if (shot.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) return shot;
  // With several physical displays, as on a foldable, screencap prints a
  // warning before the PNG and captures the first display, which is off while
  // the device is folded. Capture the display behind logical display 0.
  const display = await activePhysicalDisplay(serial, runExec);
  if (display) return capture(["-d", display]);
  const start = shot.indexOf(PNG_MAGIC);
  return start === -1 ? shot : shot.subarray(start);
}

async function activePhysicalDisplay(
  serial: string,
  runExec: typeof execBuffer,
): Promise<string | null> {
  const r = await runExec("adb", ["-s", serial, "shell", "dumpsys", "display"], {
    timeout: ADB_QUERY_TIMEOUT_MS,
  });
  if (execFailed(r)) return null;
  const dump = r.stdout.toString("utf8");
  const header = /^[ \t]*Display 0:[ \t]*$/m.exec(dump);
  if (!header) return null;
  const rest = dump.slice(header.index + header[0].length);
  const next = rest.search(/^[ \t]*Display \d+:[ \t]*$/m);
  const section = next === -1 ? rest : rest.slice(0, next);
  return section.match(/mPrimaryDisplayDevice=.*\(local:(\d+)\)/)?.[1] ?? null;
}

export async function shell(
  serial: string,
  cmd: string[],
  runExec: typeof execText = execText,
): Promise<void> {
  const r = await runExec("adb", ["-s", serial, "shell", ...cmd], {
    timeout: ADB_MUTATION_TIMEOUT_MS,
  });
  if (execFailed(r)) {
    throw new Error(`adb shell ${cmd.join(" ")} failed: ${execFailure(r)}`);
  }
}

export function shellSpawn(serial: string, cmd: string[], runSpawn: typeof spawn = spawn) {
  return runSpawn("adb", ["-s", serial, "shell", ...cmd]);
}

/**
 * Run an emulator console command and return the single value it printed. The
 * console echoes the value on its own line and then `OK`, or `KO: <reason>`
 * when it refuses. Returns null when the command fails or prints no value.
 */
export async function readEmuConsoleValue(
  serial: string,
  args: string[],
  runExec: typeof execText = execText,
): Promise<string | null> {
  const r = await runExec("adb", ["-s", serial, "emu", ...args], {
    timeout: EMU_CONSOLE_TIMEOUT_MS,
  });
  if (execFailed(r)) return null;
  return (
    r.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line && line !== "OK" && !line.startsWith("KO:")) ?? null
  );
}

export async function getDeviceSize(
  serial: string,
  runExec: typeof execText = execText,
): Promise<{ width: number; height: number }> {
  const r = await runExec("adb", ["-s", serial, "shell", "wm", "size"], {
    timeout: ADB_QUERY_TIMEOUT_MS,
  });
  if (execFailed(r)) throw new Error(`wm size failed: ${execFailure(r)}`);
  const m = r.stdout.match(/(\d+)x(\d+)/);
  if (!m) throw new Error(`Could not parse wm size output: ${r.stdout}`);
  return { width: Number(m[1]), height: Number(m[2]) };
}

export type DisplayRotation = 0 | 1 | 2 | 3;

/** Read the active display rotation rather than the user's rotation policy. */
export async function getDisplayRotation(
  serial: string,
  runExec: typeof execText = execText,
  { signal, lane }: { signal?: AbortSignal; lane?: ExecLane } = {},
): Promise<DisplayRotation> {
  const r = await runExec("adb", ["-s", serial, "shell", "dumpsys", "window", "displays"], {
    timeout: ADB_QUERY_TIMEOUT_MS,
    signal,
    lane,
  });
  if (execFailed(r)) {
    throw new Error(`dumpsys window displays failed: ${execFailure(r)}`);
  }
  return parseDisplayRotation(r.stdout);
}

/** The default display's part of `dumpsys window displays`. */
function defaultDisplayState(dump: string): string {
  const defaultDisplayMarker = dump.match(/(?:^|\n)[ \t]*Display:\s+mDisplayId=0\b/);
  if (defaultDisplayMarker?.index === undefined) return dump;
  const start = defaultDisplayMarker.index + defaultDisplayMarker[0].length;
  const remainder = dump.slice(start);
  const nextDisplay = remainder.search(/\n[ \t]*Display:\s+mDisplayId=/);
  return nextDisplay === -1 ? remainder : remainder.slice(0, nextDisplay);
}

/** The default display's rotation in `dumpsys window displays`. */
export function parseDisplayRotation(dump: string): DisplayRotation {
  const match = defaultDisplayState(dump).match(
    /\bm(?:Current|Display)?Rotation=(?:ROTATION_)?(0|1|2|3|90|180|270)\b/,
  );
  if (!match) {
    throw new Error("Could not parse active display rotation");
  }
  const value = Number(match[1]);
  return (value > 3 ? value / 90 : value) as DisplayRotation;
}

/**
 * The activity that the default display shows turned before the display turns, by the hash in
 * its `ActivityRecord{…}`, or null. Android lays out an app that opens in another orientation,
 * or the launcher on the way home, in the new rotation, and turns the display only when the
 * transition ends.
 */
export function parseFixedRotationApp(dump: string): string | null {
  return (
    /\bmFixedRotationLaunchingApp=ActivityRecord\{([0-9a-f]+) /.exec(
      defaultDisplayState(dump),
    )?.[1] ?? null
  );
}

/**
 * The rotation of one activity's configuration in `dumpsys activity activities`, from the
 * `CurrentConfiguration` of its record, or null when the dump has no such record.
 */
export function parseActivityRotation(dump: string, record: string): DisplayRotation | null {
  const lines = dump.split("\n");
  const header = lines.findIndex(
    (line) => /^\s*\*/.test(line) && line.includes(`ActivityRecord{${record} `),
  );
  if (header === -1) return null;
  for (const line of lines.slice(header + 1)) {
    // The next record starts.
    if (/^\s*\*/.test(line)) return null;
    if (!line.includes("CurrentConfiguration=")) continue;
    const match = /\bmRotation=ROTATION_(0|90|180|270)\b/.exec(line);
    return match ? ((Number(match[1]) / 90) as DisplayRotation) : null;
  }
  return null;
}

type NaturalSize = { width: number; height: number };

/**
 * The size Android configures rotation from: the `wm size` override when one is set, else the
 * physical size. An override can change the aspect, so the physical panel can name poses wrong.
 */
async function readNaturalSize(
  serial: string,
  runExec: typeof execText,
  options?: { lane?: ExecLane },
): Promise<NaturalSize> {
  const { widthPx, heightPx } = await readEffectiveDisplaySize(serial, runExec, options);
  return { width: widthPx, height: heightPx };
}

/**
 * The poses in the order Android numbers its rotations. Rotation N shows the content turned
 * N quarter turns clockwise, because the device turned N quarter turns counterclockwise
 * (`Display.getRotation()`), so rotation 1 on a phone has the bottom on the right:
 * `landscape_right` in serve-sim's names.
 */
const COUNTERCLOCKWISE_POSES = [
  "portrait",
  "landscape_right",
  "portrait_upside_down",
  "landscape_left",
] as const satisfies readonly ScreenOrientation[];

/** A display that is wider than tall at rotation 0, like a tablet's, starts one turn on. */
function naturalOffset(natural: NaturalSize): number {
  return natural.width > natural.height ? 1 : 0;
}

/** Name an Android display rotation from the device's natural display size. */
export function screenOrientationForRotation(
  rotation: DisplayRotation,
  natural: NaturalSize,
): ScreenOrientation {
  return COUNTERCLOCKWISE_POSES[(naturalOffset(natural) + rotation) % 4];
}

export function rotationForScreenOrientation(
  orientation: ScreenOrientation,
  natural: NaturalSize,
): DisplayRotation {
  const index = COUNTERCLOCKWISE_POSES.indexOf(orientation);
  return ((index - naturalOffset(natural) + 4) % 4) as DisplayRotation;
}

/** The lock status that `cmd window user-rotation` printed, named from the natural size. */
export function orientationStatus(raw: string, natural: NaturalSize | null): OrientationStatus {
  const match = raw.match(/^(free|lock)(?:\s+(\d+))?$/);
  if (!match) return { mode: "unknown", rotation: null, orientation: "unknown", pose: null, raw };
  const mode = match[1] as "free" | "lock";
  const rotation = match[2] === undefined ? null : Number(match[2]);
  if (mode === "free") return { mode, rotation, orientation: "auto", pose: null, raw };
  // A tablet locked at rotation 0 shows landscape, so the name needs the natural size.
  if (rotation === null || rotation > 3 || !natural) {
    return { mode, rotation, orientation: "unknown", pose: null, raw };
  }
  // The portrait poses sit at the even indexes of COUNTERCLOCKWISE_POSES.
  const turns = naturalOffset(natural) + rotation;
  return {
    mode,
    rotation,
    orientation: turns % 2 === 0 ? "portrait" : "landscape",
    pose: COUNTERCLOCKWISE_POSES[turns % 4],
    raw,
  };
}

async function readUserRotation(serial: string, runExec: typeof execText): Promise<string> {
  const r = await runExec("adb", ["-s", serial, "shell", "cmd", "window", "user-rotation"], {
    timeout: ADB_QUERY_TIMEOUT_MS,
  });
  if (execFailed(r)) {
    throw new Error(`cmd window user-rotation failed: ${execFailure(r)}`);
  }
  return r.stdout.trim();
}

export async function getUserRotation(
  serial: string,
  runExec: typeof execText = execText,
): Promise<OrientationStatus> {
  const [raw, natural] = await Promise.all([
    readUserRotation(serial, runExec),
    // Without the size a locked rotation is reported as unknown.
    readNaturalSize(serial, runExec).catch(() => null),
  ]);
  return orientationStatus(raw, natural);
}

export async function setUserRotation(
  serial: string,
  orientation: OrientationMode,
  runExec: typeof execText = execText,
): Promise<OrientationStatus> {
  let args = ["cmd", "window", "user-rotation", "free"];
  let natural: NaturalSize | null = null;
  if (orientation !== "auto") {
    const pose = orientation === "landscape" ? "landscape_right" : orientation;
    // `wm size` runs before each lock: the natural size can change with the device.
    natural = await readNaturalSize(serial, runExec);
    args = [
      "cmd",
      "window",
      "user-rotation",
      "lock",
      String(rotationForScreenOrientation(pose, natural)),
    ];
  }
  const r = await runExec("adb", ["-s", serial, "shell", ...args], {
    timeout: ADB_MUTATION_TIMEOUT_MS,
  });
  if (execFailed(r)) {
    throw new Error(`adb shell ${args.join(" ")} failed: ${execFailure(r)}`);
  }
  return orientationStatus(await readUserRotation(serial, runExec), natural);
}

/** The pose that the screen shows, for a recording's timeline. */
export type ShownOrientation = {
  orientation: ScreenOrientation;
  /** True while Android shows an activity turned before the display turns. */
  settling: boolean;
};

/** One recording's natural-size cache; resize/fold events invalidate it. */
export function createShownOrientationReader(serial: string, runExec: typeof execText = execText) {
  let natural: Promise<NaturalSize> | undefined;
  return {
    invalidate() {
      natural = undefined;
    },
    async read(): Promise<ShownOrientation> {
      const selected = (natural ??= readNaturalSize(serial, runExec, { lane: "background" }));
      try {
        return await getShownOrientation(serial, runExec, selected);
      } catch (error) {
        if (natural === selected) natural = undefined;
        throw error;
      }
    },
  };
}

// @ref LLP 0018#orientation-readings — an app turned before the display names the pose first
/**
 * The pose that the screen shows now: the display's, or while Android turns an activity before
 * the display, as for an app that opens in another orientation, that activity's. All reads use
 * the background lane, because a recording polls them.
 */
export async function getShownOrientation(
  serial: string,
  runExec: typeof execText = execText,
  naturalSize?: Promise<NaturalSize>,
): Promise<ShownOrientation> {
  const [natural, displays] = await Promise.all([
    naturalSize ?? readNaturalSize(serial, runExec, { lane: "background" }),
    runExec("adb", ["-s", serial, "shell", "dumpsys", "window", "displays"], {
      timeout: ADB_QUERY_TIMEOUT_MS,
      lane: "background",
    }),
  ]);
  if (execFailed(displays)) {
    throw new Error(`dumpsys window displays failed: ${execFailure(displays)}`);
  }
  let rotation = parseDisplayRotation(displays.stdout);
  const turned = parseFixedRotationApp(displays.stdout);
  if (turned !== null) {
    const activities = await runExec(
      "adb",
      ["-s", serial, "shell", "dumpsys", "activity", "activities"],
      { timeout: ADB_QUERY_TIMEOUT_MS, lane: "background" },
    );
    // Without the activity's rotation, the display's stands.
    if (!execFailed(activities)) {
      rotation = parseActivityRotation(activities.stdout, turned) ?? rotation;
    }
  }
  return {
    orientation: screenOrientationForRotation(rotation, natural),
    settling: turned !== null,
  };
}

/**
 * The pose the display shows now, from its rotation and effective size. Both reads use the
 * background lane, because the reader polls them while the stream runs.
 */
export async function getDisplayOrientation(
  serial: string,
  runExec: typeof execText = execText,
): Promise<ScreenOrientation> {
  const [natural, rotation] = await Promise.all([
    readNaturalSize(serial, runExec, { lane: "background" }),
    getDisplayRotation(serial, runExec, { lane: "background" }),
  ]);
  return screenOrientationForRotation(rotation, natural);
}

const MAX_EVENT_LINE_BYTES = 4096;

/**
 * The events-log tags after which the shown pose can change: a configuration change, which
 * every display rotation is, also a half turn; and the activity and task changes with which an
 * app opens or closes, which can turn the app before the display.
 */
export const ORIENTATION_EVENT_TAGS = [
  "configuration_changed",
  "wm_task_to_front",
  "wm_task_moved",
  "wm_task_removed",
  "wm_create_activity",
  "wm_restart_activity",
  "wm_set_resumed_activity",
  "wm_finish_activity",
] as const;

// @ref LLP 0018#orientation-readings — device events trigger a read of the shown pose
/**
 * Calls `onEvent` for each event after which the shown pose can change, until `signal` aborts,
 * from the events that ActivityTaskManager writes to the events log
 * ({@link ORIENTATION_EVENT_TAGS}). The events carry no rotation, so the caller reads it.
 * Settles when logcat exits.
 */
export function watchOrientationEvents(
  serial: string,
  onEvent: () => void,
  signal: AbortSignal,
  runSpawn: typeof spawn = spawn,
): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve, reject) => {
    // `-T 1` starts at the live edge, as the logcat hub does.
    const child = runSpawn(
      "adb",
      [
        "-s",
        serial,
        "logcat",
        "-b",
        "events",
        "-v",
        "brief",
        "-T",
        "1",
        ...ORIENTATION_EVENT_TAGS.map((tag) => `${tag}:I`),
        "*:S",
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    let pending = "";
    const onAbort = () => child.kill("SIGTERM");
    signal.addEventListener("abort", onAbort, { once: true });
    const settle = () => signal.removeEventListener("abort", onAbort);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop() ?? "";
      if (pending.length > MAX_EVENT_LINE_BYTES) pending = "";
      if (lines.some((line) => ORIENTATION_EVENT_TAGS.some((tag) => line.includes(tag)))) onEvent();
    });
    child.once("error", (error) => {
      settle();
      reject(error);
    });
    child.once("close", () => {
      settle();
      resolve();
    });
  });
}

export async function getFontScale(
  serial: string,
  runExec: typeof execText = execText,
): Promise<FontScaleStatus> {
  const r = await runExec(
    "adb",
    ["-s", serial, "shell", "settings", "get", "system", "font_scale"],
    {
      timeout: ADB_QUERY_TIMEOUT_MS,
    },
  );
  if (execFailed(r)) {
    throw new Error(`settings get system font_scale failed: ${execFailure(r)}`);
  }
  const raw = r.stdout.trim();
  const scale = Number(raw);
  if (!Number.isFinite(scale) || scale <= 0) {
    throw new Error(`Could not parse font_scale output: ${r.stdout}`);
  }
  return { scale, raw };
}

export async function setFontScale(
  serial: string,
  scale: number,
  runExec: typeof execText = execText,
): Promise<FontScaleStatus> {
  if (!Number.isFinite(scale) || scale < 0.7 || scale > 2) {
    throw new Error("font scale must be between 0.7 and 2.0");
  }
  const normalized = scale.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
  const args = ["settings", "put", "system", "font_scale", normalized];
  const r = await runExec("adb", ["-s", serial, "shell", ...args], {
    timeout: ADB_MUTATION_TIMEOUT_MS,
  });
  if (execFailed(r)) {
    throw new Error(`adb shell ${args.join(" ")} failed: ${execFailure(r)}`);
  }
  return getFontScale(serial, runExec);
}

function nightModeFromRaw(raw: string): NightMode | "unknown" {
  const match = raw.match(/Night mode:\s*(\S+)/i);
  const value = (match?.[1] ?? raw).trim().toLowerCase();
  if (value === "yes") return "dark";
  if (value === "no") return "light";
  if (value === "auto") return "auto";
  return "unknown";
}

export async function getNightMode(
  serial: string,
  runExec: typeof execText = execText,
): Promise<NightModeStatus> {
  const r = await runExec("adb", ["-s", serial, "shell", "cmd", "uimode", "night"], {
    timeout: ADB_QUERY_TIMEOUT_MS,
  });
  if (execFailed(r)) {
    throw new Error(`cmd uimode night failed: ${execFailure(r)}`);
  }
  const raw = r.stdout.trim();
  return { mode: nightModeFromRaw(raw), raw };
}

export async function setNightMode(
  serial: string,
  mode: NightMode,
  runExec: typeof execText = execText,
): Promise<NightModeStatus> {
  const value = mode === "dark" ? "yes" : mode === "light" ? "no" : "auto";
  const args = ["cmd", "uimode", "night", value];
  const r = await runExec("adb", ["-s", serial, "shell", ...args], {
    timeout: ADB_MUTATION_TIMEOUT_MS,
  });
  if (execFailed(r)) {
    throw new Error(`adb shell ${args.join(" ")} failed: ${execFailure(r)}`);
  }
  return getNightMode(serial, runExec);
}

async function globalSetting(
  serial: string,
  name: string,
  runExec: typeof execText = execText,
): Promise<string> {
  const r = await runExec("adb", ["-s", serial, "shell", "settings", "get", "global", name], {
    timeout: ADB_QUERY_TIMEOUT_MS,
  });
  if (execFailed(r)) {
    throw new Error(`settings get global ${name} failed: ${execFailure(r)}`, {
      cause: r.error ?? undefined,
    });
  }
  return r.stdout.trim();
}

function radioStatusFromSetting(raw: string): NetworkRadioStatus {
  if (raw === "1") return "enabled";
  if (raw === "0") return "disabled";
  return "unknown";
}

export async function getNetworkStatus(
  serial: string,
  runExec: typeof execText = execText,
): Promise<NetworkStatus> {
  const [wifiRaw, mobileDataRaw] = await Promise.all([
    globalSetting(serial, "wifi_on", runExec),
    globalSetting(serial, "mobile_data", runExec),
  ]);
  const wifi = radioStatusFromSetting(wifiRaw);
  const mobileData = radioStatusFromSetting(mobileDataRaw);
  const radios = [wifi, mobileData];
  const knownRadios = radios.filter((radio) => radio !== "unknown");
  const enabled =
    knownRadios.length === 0 ? null : knownRadios.some((radio) => radio === "enabled");
  return {
    enabled,
    wifi,
    mobileData,
    raw: {
      wifi: wifiRaw,
      mobileData: mobileDataRaw,
    },
  };
}

export async function setNetworkEnabled(
  serial: string,
  enabled: boolean,
  runExec: typeof execText = execText,
): Promise<NetworkStatus> {
  const action = enabled ? "enable" : "disable";
  for (const service of ["wifi", "data"]) {
    const args = ["svc", service, action];
    const r = await runExec("adb", ["-s", serial, "shell", ...args], {
      timeout: ADB_MUTATION_TIMEOUT_MS,
    });
    if (execFailed(r)) {
      throw new Error(`adb shell ${args.join(" ")} failed: ${execFailure(r)}`);
    }
  }
  return getNetworkStatus(serial, runExec);
}

function parseSpeedBitsPerSecToKbps(raw: string, direction: "download" | "upload"): number | null {
  const match = new RegExp(`${direction}\\s+speed:\\s*(-?\\d+(?:\\.\\d+)?)\\s*bits\\/s`, "i").exec(
    raw,
  );
  if (!match) {
    throw new Error(`unexpected emulator network status output: missing ${direction} speed`);
  }
  const bitsPerSec = Number(match[1]);
  if (!Number.isFinite(bitsPerSec) || bitsPerSec < 0) {
    throw new Error(
      `unexpected emulator network status output: invalid ${direction} speed "${match[1]}"`,
    );
  }
  return bitsPerSec === 0 ? null : bitsPerSec / 1000;
}

export function parseNetworkBandwidthStatus(raw: string): NetworkBandwidthStatus {
  return {
    downKbps: parseSpeedBitsPerSecToKbps(raw, "download"),
    upKbps: parseSpeedBitsPerSecToKbps(raw, "upload"),
    raw: raw.trim(),
  };
}

export async function getNetworkBandwidth(
  serial: string,
  runExec: typeof execText = execText,
): Promise<NetworkBandwidthStatus> {
  if (!isEmulatorSerial(serial)) {
    throw new Error("network bandwidth control is only supported for Android Emulators");
  }
  const r = await runExec("adb", ["-s", serial, "emu", "network", "status"], {
    timeout: EMU_CONSOLE_TIMEOUT_MS,
  });
  if (execFailed(r)) {
    throw new Error(`adb emu network status failed: ${execFailure(r)}`);
  }
  const output = `${r.stdout}${r.stderr}`;
  if (/^\s*KO:/m.test(output)) {
    throw new Error(`adb emu network status failed: ${output.trim()}`);
  }
  return parseNetworkBandwidthStatus(r.stdout);
}

export async function setNetworkBandwidth(
  serial: string,
  options: NetworkBandwidthRequest,
  runExec: typeof execText = execText,
): Promise<NetworkBandwidthStatus> {
  if (!isEmulatorSerial(serial)) {
    throw new Error("network bandwidth control is only supported for Android Emulators");
  }
  const parsed = parseNetworkBandwidthRequest(options as Record<string, unknown>);
  let downKbps = parsed.downKbps;
  let upKbps = parsed.upKbps;
  if (downKbps === undefined || upKbps === undefined) {
    const current = await getNetworkBandwidth(serial, runExec);
    if (downKbps === undefined) downKbps = current.downKbps;
    if (upKbps === undefined) upKbps = current.upKbps;
  }
  // Android emulator console `network speed` expects `full` or `<upKbps>:<downKbps>` (upload first).
  const up = upKbps ?? 0;
  const down = downKbps ?? 0;
  const speedArg = up === 0 && down === 0 ? "full" : `${up}:${down}`;
  const r = await runExec("adb", ["-s", serial, "emu", "network", "speed", speedArg], {
    timeout: EMU_CONSOLE_TIMEOUT_MS,
  });
  if (execFailed(r)) {
    throw new Error(`adb emu network speed ${speedArg} failed: ${execFailure(r)}`);
  }
  const output = `${r.stdout}${r.stderr}`;
  if (/^\s*KO:/m.test(output)) {
    throw new Error(`adb emu network speed ${speedArg} failed: ${output.trim()}`);
  }
  return getNetworkBandwidth(serial, runExec);
}

async function secureSetting(
  serial: string,
  name: string,
  runExec: typeof execText = execText,
): Promise<string> {
  const r = await runExec("adb", ["-s", serial, "shell", "settings", "get", "secure", name], {
    timeout: ADB_QUERY_TIMEOUT_MS,
  });
  if (execFailed(r)) {
    throw new Error(`settings get secure ${name} failed: ${execFailure(r)}`, {
      cause: r.error ?? undefined,
    });
  }
  return r.stdout.trim();
}

async function mutateShell(
  serial: string,
  args: readonly string[],
  runExec: typeof execText = execText,
): Promise<void> {
  const r = await runExec("adb", ["-s", serial, "shell", ...args], {
    timeout: ADB_MUTATION_TIMEOUT_MS,
  });
  if (execFailed(r)) {
    throw new Error(`adb shell ${args.join(" ")} failed: ${execFailure(r)}`);
  }
}

/** Android's "Remove animations" toggle moves all three scales, so read and write them as one. */
const ANIMATION_SCALE_KEYS = [
  "transition_animation_scale",
  "window_animation_scale",
  "animator_duration_scale",
] as const;

/** Mirrors React Native's `AccessibilityInfoModule`, which is on only at exactly zero. */
function reduceMotionFromScale(raw: string): boolean {
  return raw !== "" && Number(raw.replace(",", ".")) === 0;
}

/** An unset key reads back as the literal `null`, so anything but an int is off. */
function enabledFromIntSetting(raw: string): boolean {
  return /^[+-]?\d+$/.test(raw) && Number(raw) !== 0;
}

/** Read the animation scales, with `transition_animation_scale` as the authority. */
export async function getReduceMotion(
  serial: string,
  runExec: typeof execText = execText,
): Promise<ReduceMotionStatus> {
  const [transition, window, animator] = await Promise.all([
    globalSetting(serial, ANIMATION_SCALE_KEYS[0], runExec),
    globalSetting(serial, ANIMATION_SCALE_KEYS[1], runExec),
    globalSetting(serial, ANIMATION_SCALE_KEYS[2], runExec),
  ]);
  return {
    enabled: reduceMotionFromScale(transition),
    raw: { transition, window, animator },
  };
}

/** Write `0` to disable animations and `1` to restore the Android defaults. */
export async function setReduceMotion(
  serial: string,
  enabled: boolean,
  runExec: typeof execText = execText,
): Promise<ReduceMotionStatus> {
  const value = enabled ? "0" : "1";
  for (const key of ANIMATION_SCALE_KEYS) {
    await mutateShell(serial, ["settings", "put", "global", key, value], runExec);
  }
  return getReduceMotion(serial, runExec);
}

export async function getHighTextContrast(
  serial: string,
  runExec: typeof execText = execText,
): Promise<HighTextContrastStatus> {
  const raw = await secureSetting(serial, "high_text_contrast_enabled", runExec);
  return { enabled: enabledFromIntSetting(raw), raw };
}

/** Write the flag as the `1` or `0` int Android's `Settings.Secure` stores. */
export async function setHighTextContrast(
  serial: string,
  enabled: boolean,
  runExec: typeof execText = execText,
): Promise<HighTextContrastStatus> {
  await mutateShell(
    serial,
    ["settings", "put", "secure", "high_text_contrast_enabled", enabled ? "1" : "0"],
    runExec,
  );
  return getHighTextContrast(serial, runExec);
}

/** The adjustment Android's own Bold text toggle writes. */
const FONT_WEIGHT_BOLD_ADJUSTMENT = 300;

export async function getFontWeight(
  serial: string,
  runExec: typeof execText = execText,
): Promise<FontWeightStatus> {
  const raw = await secureSetting(serial, "font_weight_adjustment", runExec);
  return { enabled: enabledFromIntSetting(raw), raw };
}

/** `Configuration.fontWeightAdjustment` reads this key, so native and Compose text bold too. */
export async function setFontWeight(
  serial: string,
  enabled: boolean,
  runExec: typeof execText = execText,
): Promise<FontWeightStatus> {
  await mutateShell(
    serial,
    [
      "settings",
      "put",
      "secure",
      "font_weight_adjustment",
      String(enabled ? FONT_WEIGHT_BOLD_ADJUSTMENT : 0),
    ],
    runExec,
  );
  return getFontWeight(serial, runExec);
}

/** `dumpsys input` lists one `Classes:` line per device; a physical keyboard types letters and is not virtual. */
export function hardwareKeyboardFromClasses(dump: string): boolean {
  return dump.split("\n").some((line) => {
    const classes = /^\s*Classes:\s*(.+)$/.exec(line)?.[1];
    if (!classes) return false;
    const parts = classes.split("|").map((part) => part.trim());
    return parts.includes("ALPHAKEY") && !parts.includes("VIRTUAL");
  });
}

const HARDWARE_KEYBOARD_TTL_MS = 60_000;
const hardwareKeyboardCache = new Map<string, { at: number; present: boolean }>();

/** Cached because the settings poll is frequent and an attached keyboard rarely changes. */
async function hardwareKeyboardPresent(
  serial: string,
  runExec: typeof execText,
  now: () => number = Date.now,
): Promise<boolean> {
  const cached = hardwareKeyboardCache.get(serial);
  if (cached && now() - cached.at < HARDWARE_KEYBOARD_TTL_MS) return cached.present;
  const result = await runExec("adb", ["-s", serial, "shell", "dumpsys input | grep Classes:"], {
    timeout: ADB_QUERY_TIMEOUT_MS,
    lane: "background",
  });
  const present = hardwareKeyboardFromClasses(result.stdout ?? "");
  hardwareKeyboardCache.set(serial, { at: now(), present });
  return present;
}

export function clearHardwareKeyboardCache(): void {
  hardwareKeyboardCache.clear();
}

export async function getSoftwareKeyboard(
  serial: string,
  runExec: typeof execText = execText,
): Promise<SoftwareKeyboardStatus> {
  const [raw, hardwareKeyboard] = await Promise.all([
    secureSetting(serial, "show_ime_with_hard_keyboard", runExec),
    hardwareKeyboardPresent(serial, runExec),
  ]);
  return { enabled: enabledFromIntSetting(raw), raw, hardwareKeyboard };
}

export async function setSoftwareKeyboard(
  serial: string,
  enabled: boolean,
  runExec: typeof execText = execText,
): Promise<SoftwareKeyboardStatus> {
  await mutateShell(
    serial,
    ["settings", "put", "secure", "show_ime_with_hard_keyboard", enabled ? "1" : "0"],
    runExec,
  );
  return getSoftwareKeyboard(serial, runExec);
}

const DISPLAY_DENSITY_MIN_DPI = 72;

/** `wm density` reports the physical density and, only when set, the override. */
async function readDisplayDensity(
  serial: string,
  runExec: typeof execText = execText,
): Promise<{ physical: number; override: number | null; raw: string }> {
  const r = await runExec("adb", ["-s", serial, "shell", "wm", "density"], {
    timeout: ADB_QUERY_TIMEOUT_MS,
  });
  if (execFailed(r)) throw new Error(`wm density failed: ${execFailure(r)}`);
  const raw = r.stdout.trim();
  const physical = Number(/Physical density:\s*(\d+)/.exec(raw)?.[1]);
  if (!Number.isFinite(physical) || physical <= 0) {
    throw new Error(`Could not parse wm density output: ${raw}`);
  }
  const override = /Override density:\s*(\d+)/.exec(raw)?.[1];
  return { physical, override: override === undefined ? null : Number(override), raw };
}

/**
 * `wm size` with the override preferred, unlike {@link getDeviceSize}, which
 * reports the panel the stream is encoded from.
 */
export async function readEffectiveDisplaySize(
  serial: string,
  runExec: typeof execText = execText,
  { lane }: { lane?: ExecLane } = {},
): Promise<{ widthPx: number; heightPx: number }> {
  const r = await runExec("adb", ["-s", serial, "shell", "wm", "size"], {
    timeout: ADB_QUERY_TIMEOUT_MS,
    lane,
  });
  if (execFailed(r)) throw new Error(`wm size failed: ${execFailure(r)}`);
  const raw = r.stdout.trim();
  const size = /Override size:\s*(\d+)x(\d+)/.exec(raw) ?? /Physical size:\s*(\d+)x(\d+)/.exec(raw);
  const widthPx = Number(size?.[1]);
  const heightPx = Number(size?.[2]);
  if (!Number.isFinite(widthPx) || widthPx <= 0 || !Number.isFinite(heightPx) || heightPx <= 0) {
    throw new Error(`Could not parse wm size output: ${raw}`);
  }
  return { widthPx, heightPx };
}

/** Report the override as a ratio of the device's own physical density. */
export async function getDisplayDensity(
  serial: string,
  runExec: typeof execText = execText,
): Promise<DisplayDensityStatus> {
  const [{ physical, override, raw }, { widthPx, heightPx }] = await Promise.all([
    readDisplayDensity(serial, runExec),
    readEffectiveDisplaySize(serial, runExec),
  ]);
  const density = override ?? physical;
  return {
    scale: Math.round((density / physical) * 1000) / 1000,
    // `swNNNdp` keys off the smallest dimension, so this survives rotation.
    widthDp: Math.round((Math.min(widthPx, heightPx) * 160) / density),
    raw,
  };
}

/** The default step must clear the override, not pin it to the physical density. */
export async function setDisplayDensity(
  serial: string,
  scale: number,
  runExec: typeof execText = execText,
): Promise<DisplayDensityStatus> {
  if (!Number.isFinite(scale) || scale < 0.5 || scale > 2) {
    throw new Error("display size scale must be between 0.5 and 2.0");
  }
  const { physical } = await readDisplayDensity(serial, runExec);
  const density = Math.round(physical * scale);
  if (density < DISPLAY_DENSITY_MIN_DPI) {
    throw new Error(
      `display density ${density} is below the Android minimum of ${DISPLAY_DENSITY_MIN_DPI}`,
    );
  }
  await mutateShell(
    serial,
    ["wm", "density", density === physical ? "reset" : String(density)],
    runExec,
  );
  return getDisplayDensity(serial, runExec);
}

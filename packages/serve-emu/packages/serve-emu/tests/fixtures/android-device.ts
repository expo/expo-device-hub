import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Helpers for the device e2e tests. They run only against the emulator that
 * `SERVE_EMU_AUDIO_E2E_SERIAL` names, and always pass `-s <serial>` to adb.
 */
export const E2E_SERIAL = process.env.SERVE_EMU_AUDIO_E2E_SERIAL?.trim() || null;

const TONE_DEX_ON_DEVICE = "/data/local/tmp/serve-emu-tone.dex";

function androidSdkRoot(): string {
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    join(homedir(), "Library/Android/sdk"),
    join(homedir(), "Android/Sdk"),
  ];
  const root = candidates.find((candidate) => candidate && existsSync(candidate));
  if (!root) throw new Error("no Android SDK: set ANDROID_HOME");
  return root;
}

// Released versions only (`android-36.1`, `35.0.0`): `android-Baklava` or `36.0.0-rc1` do not sort.
const RELEASED_VERSION = /^(?:android-)?\d+(?:\.\d+)*$/;

function newestChild(dir: string, contains: string): string {
  const version = (name: string) =>
    name
      .replace(/^android-/, "")
      .split(".")
      .map(Number);
  const names = existsSync(dir)
    ? readdirSync(dir).filter(
        (name) => RELEASED_VERSION.test(name) && existsSync(join(dir, name, contains)),
      )
    : [];
  names.sort((a, b) => {
    const left = version(a);
    const right = version(b);
    for (let index = 0; index < Math.max(left.length, right.length); index++) {
      const difference = (left[index] ?? 0) - (right[index] ?? 0);
      if (difference) return difference;
    }
    return 0;
  });
  const newest = names.at(-1);
  if (!newest) throw new Error(`no ${contains} under ${dir}`);
  return join(dir, newest, contains);
}

/** Compiles the tone program to a dex with javac and the SDK's d8. Returns the dex path. */
export function buildToneDex(outDir: string): string {
  const sdk = androidSdkRoot();
  const androidJar = newestChild(join(sdk, "platforms"), "android.jar");
  const d8 = newestChild(join(sdk, "build-tools"), "d8");
  const source = join(import.meta.dir, "android-tone", "Tone.java");
  execFileSync(
    "javac",
    ["-source", "8", "-target", "8", "-nowarn", "-cp", androidJar, "-d", outDir, source],
    {
      stdio: "pipe",
    },
  );
  execFileSync(
    d8,
    ["--min-api", "26", "--lib", androidJar, "--output", outDir, join(outDir, "Tone.class")],
    {
      stdio: "pipe",
    },
  );
  return join(outDir, "classes.dex");
}

const execFileAsync = promisify(execFile);

/** Runs adb for `serial` without blocking the event loop, which would stall capture. */
export async function adb(serial: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("adb", ["-s", serial, ...args], {
    encoding: "utf8",
    timeout: 30_000,
  });
  return stdout;
}

/**
 * Pushes the tone program, turns on touch sounds, raises the media volume, and opens Settings,
 * so that a tap in the middle of the screen hits a list item and plays the system click.
 */
export async function prepareAudioDevice(serial: string, toneDex: string): Promise<void> {
  await adb(serial, "push", toneDex, TONE_DEX_ON_DEVICE);
  await adb(serial, "shell", "settings", "put", "system", "sound_effects_enabled", "1");
  // A new AVD starts at media volume 5 of 15; the key goes up to the safe-volume limit.
  await adb(serial, "shell", Array(16).fill("input keyevent KEYCODE_VOLUME_UP").join(";"));
  // Start Settings fresh on its main list; an earlier tap can leave it on a sub-page.
  await adb(serial, "shell", "am", "force-stop", "com.android.settings");
  await adb(serial, "shell", "am", "start", "-W", "-a", "android.settings.SETTINGS");
}

/** Plays a sine of `frequency` Hz for `millis` ms as app media audio, and waits for it. */
export function playTone(
  serial: string,
  frequency: number,
  millis: number,
  rightFrequency = frequency,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "adb",
      [
        "-s",
        serial,
        "shell",
        `CLASSPATH=${TONE_DEX_ON_DEVICE} app_process / Tone ${frequency} ${millis} ${rightFrequency}`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 && output.includes("tone done")
        ? resolve()
        : reject(new Error(`tone program failed (${code}): ${output.trim()}`)),
    );
  });
}

/** Taps the middle of the screen, which plays the system click on a Settings list item. */
export async function tapCenter(serial: string): Promise<void> {
  const size = /(\d+)x(\d+)/.exec(await adb(serial, "shell", "wm", "size"));
  if (!size) throw new Error("could not read the screen size");
  const x = Math.round(Number(size[1]) / 2);
  const y = Math.round(Number(size[2]) / 2);
  await adb(serial, "shell", "input", "tap", String(x), String(y));
}

import { afterAll, beforeEach, expect, jest, mock, test } from "bun:test";
import { useTempStateDir } from "../helpers";

const state = useTempStateDir();
const childProcess = await import("child_process");
const fileSystem = { ...(await import("fs")) };

const SIZES = ["extra-small", "small", "medium", "large"];

/** The simulator. A read takes its value when it starts, however late its answer is. */
let simulator: { appearance: string; contrast: string; size: string; reduceMotion: string };
let started: string[] = [];
let running = 0;
let mostRunning = 0;
let nativeReads: string[] = [];
let readNative: (setting: string) => Promise<number>;
/** Commands whose answer waits until the test lets it go. */
let held: { command: string; answer: (error?: Error, output?: string) => void }[] = [];
let holdCommand: string | null = null;

function nativeValue(setting: string): number {
  if (setting === "appearance") return simulator.appearance === "dark" ? 2 : 1;
  if (setting === "increase_contrast") return simulator.contrast === "enabled" ? 2 : 1;
  return SIZES.indexOf(simulator.size) + 1;
}

function simctlValue(command: string): string {
  if (command === "appearance") return simulator.appearance;
  if (command === "increase_contrast") return simulator.contrast;
  // simctl prints some sizes with a capital letter.
  if (command === "content_size") return simulator.size.replace("small", "Small");
  return JSON.stringify({ "reduce-motion": simulator.reduceMotion, voiceover: "off" });
}

mock.module("child_process", () => ({
  ...childProcess,
  execFile(
    _file: string,
    args: string[],
    _options: object,
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) {
    const write = args[1] === "ui" ? args[4] : args.includes("set") ? args.at(-1) : undefined;
    const command = args[1] === "ui" ? args[3]! : write ? "set" : args.at(-1)!;
    if (write && args[3] === "appearance") simulator.appearance = write;
    if (write && args.includes("reduce-motion")) simulator.reduceMotion = write;
    if (!write) started.push(command);
    const value = simctlValue(command);
    mostRunning = Math.max(mostRunning, ++running);
    const answer = (error?: Error, output = value) => {
      running--;
      callback(error ?? null, error ? "" : output, "");
    };
    if (!write && command === holdCommand) held.push({ command, answer });
    else setImmediate(() => answer());
  },
}));
mock.module("fs", () => ({
  ...fileSystem,
  existsSync: (path: string) =>
    path.endsWith("/simax/serve-sim-ax-settings") || fileSystem.existsSync(path),
}));
mock.module("../../native", () => ({
  setHardwareKeyboard: async () => true,
  readSimulatorUiSetting: (_udid: string, setting: string) => {
    nativeReads.push(setting);
    return readNative(setting);
  },
}));

const { getUiStatus, setUiOption } = await import("../../ui-settings");

const EXPECTED = {
  appearance: "dark",
  "increase-contrast": "on",
  "text-size": "small",
  "reduce-motion": "on",
  voiceover: "off",
  "hardware-keyboard": "on",
  "show-borders": "unsupported",
};

async function until(condition: () => boolean) {
  for (let i = 0; i < 1_000 && !condition(); i++) await new Promise((r) => setImmediate(r));
  expect(condition()).toBe(true);
}

/** Starts a read and stops it at its last step, with the values it has read so far. */
async function heldRead(udid: string) {
  holdCommand = "status";
  const read = getUiStatus(udid);
  await until(() => held.length === 1);
  holdCommand = null;
  return { read, release: held[0]!.answer };
}

beforeEach(() => {
  simulator = { appearance: "dark", contrast: "enabled", size: "small", reduceMotion: "on" };
  started = [];
  held = [];
  holdCommand = null;
  mostRunning = 0;
  nativeReads = [];
  readNative = async (setting) => nativeValue(setting);
});
afterAll(() => state.restore());

test("simctl is not started for the settings that CoreSimulator can read", async () => {
  expect(await getUiStatus("A")).toMatchObject(EXPECTED);
  expect(nativeReads.sort()).toEqual(["appearance", "content_size", "increase_contrast"]);
  expect(started).toEqual(["status"]);
});

test("without the CoreSimulator getters the commands run one at a time", async () => {
  readNative = async () => {
    throw new Error("not available on this CoreSimulator");
  };
  expect(await getUiStatus("A")).toMatchObject(EXPECTED);
  expect(started.sort()).toEqual(["appearance", "content_size", "increase_contrast", "status"]);
  expect(mostRunning).toBe(1);
});

// The raw values that CoreSimulator returned for each value set with `simctl ui`.
test.each([
  ["appearance", 1, "appearance", "light"],
  ["appearance", 2, "appearance", "dark"],
  ["increase_contrast", 1, "increase-contrast", "off"],
  ["increase_contrast", 2, "increase-contrast", "on"],
  ["content_size", 1, "text-size", "extra-small"],
  ["content_size", 2, "text-size", "small"],
  ["content_size", 3, "text-size", "medium"],
  ["content_size", 4, "text-size", "large"],
  ["content_size", 5, "text-size", "extra-large"],
  ["content_size", 6, "text-size", "extra-extra-large"],
  ["content_size", 7, "text-size", "extra-extra-extra-large"],
  ["content_size", 8, "text-size", "accessibility-medium"],
  ["content_size", 9, "text-size", "accessibility-large"],
  ["content_size", 10, "text-size", "accessibility-extra-large"],
  ["content_size", 11, "text-size", "accessibility-extra-extra-large"],
  ["content_size", 12, "text-size", "accessibility-extra-extra-extra-large"],
])("CoreSimulator's %s %d is %s %s", async (setting, raw, option, value) => {
  readNative = async (read) => (read === setting ? raw : nativeValue(read));
  expect((await getUiStatus("A"))[option]).toBe(value);
  expect(started).toEqual(["status"]);
});

test("simctl answers for a value that serve-sim does not know", async () => {
  readNative = async (setting) => (setting === "content_size" ? 99 : nativeValue(setting));
  expect(await getUiStatus("A")).toMatchObject(EXPECTED);
  expect(started.sort()).toEqual(["content_size", "status"]);
});

test("three viewers that ask while a read runs get one more read, after it", async () => {
  const { read, release } = await heldRead("A");
  const later = [getUiStatus("A"), getUiStatus("A"), getUiStatus("A")];
  await new Promise((resolve) => setImmediate(resolve));
  expect(started).toEqual(["status"]);
  release();
  for (const status of await Promise.all([read, ...later])) expect(status).toMatchObject(EXPECTED);
  expect(started).toEqual(["status", "status"]);
  expect(mostRunning).toBe(1);
  await getUiStatus("A");
  expect(started).toHaveLength(3);
});

test("a held read of one device does not hold another device", async () => {
  const { read, release } = await heldRead("A");
  expect(await getUiStatus("B")).toMatchObject(EXPECTED);
  release();
  await read;
});

test("a read that was asked for after a change through serve-sim has the new values", async () => {
  const { read, release } = await heldRead("A");
  await setUiOption("A", "appearance", "light");
  await setUiOption("A", "reduce-motion", "off");
  const after = getUiStatus("A");
  release();
  expect(await read).toMatchObject({ appearance: "dark", "reduce-motion": "on" });
  expect(await after).toMatchObject({ appearance: "light", "reduce-motion": "off" });
});

test("a change made elsewhere before the waiting read starts is in its answer", async () => {
  const { read, release } = await heldRead("A");
  const after = getUiStatus("A");
  // As simctl, another serve-sim server or the Settings app would.
  simulator = { appearance: "light", contrast: "disabled", size: "large", reduceMotion: "off" };
  release();
  await read;
  expect(await after).toMatchObject({
    appearance: "light",
    "increase-contrast": "off",
    "text-size": "large",
    "reduce-motion": "off",
  });
});

test("a change during a slow getter is in the next answer", async () => {
  let answer = () => {};
  readNative = (setting) => {
    const value = nativeValue(setting);
    if (setting !== "appearance") return Promise.resolve(value);
    return new Promise((resolve) => (answer = () => resolve(value)));
  };
  const read = getUiStatus("A");
  await until(() => nativeReads.length === 1);
  await setUiOption("A", "appearance", "light");
  const after = getUiStatus("A");
  readNative = async (setting) => nativeValue(setting);
  answer();
  expect((await read).appearance).toBe("dark");
  expect((await after).appearance).toBe("light");
});

test("the waiting read starts after a read that failed", async () => {
  const { read, release } = await heldRead("A");
  const after = getUiStatus("A");
  release(new Error("the helper failed"));
  expect(await read).toMatchObject({ appearance: "dark", "reduce-motion": "unsupported" });
  expect(await after).toMatchObject(EXPECTED);
});

test("the waiting read starts after a read that rejected", async () => {
  const { read, release } = await heldRead("A");
  const after = getUiStatus("A");
  release(undefined, "null");
  await expect(read).rejects.toThrow();
  expect(await after).toMatchObject(EXPECTED);
});

test("a getter that hangs is unsupported, is not called again, and lets the next read start", async () => {
  jest.useFakeTimers();
  try {
    let answer = (_value: number) => {};
    readNative = (setting) =>
      setting === "appearance"
        ? new Promise((resolve) => (answer = resolve))
        : Promise.resolve(nativeValue(setting));
    const calls = () => nativeReads.filter((setting) => setting === "appearance").length;
    const unsupported = { ...EXPECTED, appearance: "unsupported" };

    const read = getUiStatus("A");
    const waiting = getUiStatus("A");
    jest.advanceTimersByTime(30_000);
    expect(await read).toMatchObject(unsupported);
    // No timer moves from here on: these reads must not wait for the getter again.
    expect(await waiting).toMatchObject(unsupported);
    expect(await getUiStatus("A")).toMatchObject(unsupported);
    expect(calls()).toBe(1);

    answer(2);
    readNative = async (setting) => nativeValue(setting);
    await new Promise((resolve) => setImmediate(resolve));
    expect(await getUiStatus("A")).toMatchObject(EXPECTED);
    expect(calls()).toBe(2);
  } finally {
    jest.useRealTimers();
  }
});

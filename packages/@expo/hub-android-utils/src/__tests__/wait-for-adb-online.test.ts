import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearSdkRootsCache } from "../sdk-paths";
import { AVD_NAME_TIMEOUT_MS, waitForAdbOnline } from "../wait-for-adb-online";

const listed = (value: string[]) => ({ value, error: null });
const named = (value: string | null) => ({ value, error: null });

describe("waitForAdbOnline", () => {
  test("resolves on the first poll when the serial is already online", async () => {
    let calls = 0;
    const listSerialsFn = async () => {
      calls++;
      return listed(["emulator-5554"]);
    };
    const readAvdNameFn = async () => named("Pixel_9");
    expect(
      (await waitForAdbOnline("emulator-5554", 1000, { listSerialsFn, readAvdNameFn })).value,
    ).toBe("Pixel_9");
    expect(calls).toBe(1);
  });

  test("reports which AVD is online at the serial, whichever it is", async () => {
    const names: Record<string, string> = {
      "emulator-5554": "j5-tester-1",
      "emulator-5556": "j5-tester-2",
    };
    const listSerialsFn = async () => listed(["emulator-5554", "emulator-5556"]);
    const readAvdNameFn = async (serial: string) => named(names[serial] ?? null);
    const online = await waitForAdbOnline("emulator-5554", 1000, { listSerialsFn, readAvdNameFn });
    expect(online).toEqual({ value: "j5-tester-1", error: null });
  });

  test("keeps polling until the serial comes online without reading its name early", async () => {
    let listCalls = 0;
    let nameCalls = 0;
    const listSerialsFn = async () => {
      listCalls++;
      return listed(listCalls >= 3 ? ["emulator-5554"] : []);
    };
    const readAvdNameFn = async () => {
      nameCalls++;
      return named("Pixel_9");
    };
    const online = await waitForAdbOnline("emulator-5554", 1000, {
      listSerialsFn,
      readAvdNameFn,
      pollIntervalMs: 1,
    });
    expect(online).toEqual({ value: "Pixel_9", error: null });
    expect(listCalls).toBe(3);
    expect(nameCalls).toBe(1);
  });

  test("resolves null without error once the timeout elapses while absent", async () => {
    let calls = 0;
    const listSerialsFn = async () => {
      calls++;
      return listed([]);
    };
    const online = await waitForAdbOnline("emulator-5554", 30, {
      listSerialsFn,
      pollIntervalMs: 10,
    });
    expect(online).toEqual({ value: null, error: null });
    expect(calls).toBeGreaterThanOrEqual(1);
  });

  test("only matches the target serial", async () => {
    let nameCalls = 0;
    const listSerialsFn = async () => listed(["emulator-5556"]);
    const readAvdNameFn = async () => {
      nameCalls++;
      return named("wrong");
    };
    const online = await waitForAdbOnline("emulator-5554", 30, {
      listSerialsFn,
      readAvdNameFn,
      pollIntervalMs: 10,
    });
    expect(online).toEqual({ value: null, error: null });
    expect(nameCalls).toBe(0);
  });

  test("returns a thrown lister error on the first poll", async () => {
    let calls = 0;
    const listSerialsFn = async () => {
      calls++;
      throw new Error("adb unavailable");
    };
    const online = await waitForAdbOnline("emulator-5554", 1000, {
      listSerialsFn,
      pollIntervalMs: 10,
    });
    expect(online.value).toBeNull();
    expect(online.error).not.toBeNull();
    expect(calls).toBe(1);
  });

  test("resolves null without polling when the signal is already aborted", async () => {
    let calls = 0;
    const listSerialsFn = async () => {
      calls++;
      return listed(["emulator-5554"]);
    };
    const online = await waitForAdbOnline("emulator-5554", 1000, {
      listSerialsFn,
      pollIntervalMs: 1,
      signal: AbortSignal.abort(),
    });
    expect(online).toEqual({ value: null, error: null });
    expect(calls).toBe(0);
  });

  test("stops polling once the signal aborts", async () => {
    const controller = new AbortController();
    let calls = 0;
    const listSerialsFn = async () => {
      calls++;
      controller.abort();
      return listed([]);
    };
    const online = await waitForAdbOnline("emulator-5554", 1000, {
      listSerialsFn,
      pollIntervalMs: 1,
      signal: controller.signal,
    });
    expect(online).toEqual({ value: null, error: null });
    expect(calls).toBe(1);
  });

  test("returns a lister result error on the first poll", async () => {
    let calls = 0;
    const error = { message: "adb starting", error: new Error("not ready") };
    const listSerialsFn = async () => {
      calls++;
      return { value: [], error };
    };
    const online = await waitForAdbOnline("emulator-5554", 1000, {
      listSerialsFn,
      pollIntervalMs: 1,
    });
    expect(online).toEqual({ value: null, error });
    expect(calls).toBe(1);
  });

  test("retries transient AVD name failures until the name is readable", async () => {
    let nameCalls = 0;
    const listSerialsFn = async () => listed(["emulator-5554"]);
    const readAvdNameFn = async () => {
      nameCalls++;
      if (nameCalls < 3) {
        return { value: null, error: { message: "console busy", error: new Error("not ready") } };
      }
      return named("Pixel_9");
    };
    const online = await waitForAdbOnline("emulator-5554", 1000, {
      listSerialsFn,
      readAvdNameFn,
      pollIntervalMs: 1,
    });
    expect(online).toEqual({ value: "Pixel_9", error: null });
    expect(nameCalls).toBe(3);
  });

  test("returns the last AVD name error on timeout without falling back to the serial", async () => {
    const error = { message: "console unavailable", error: new Error("closed") };
    const listSerialsFn = async () => listed(["emulator-5554"]);
    const readAvdNameFn = async () => ({ value: null, error });
    const online = await waitForAdbOnline("emulator-5554", 40, {
      listSerialsFn,
      readAvdNameFn,
      pollIntervalMs: 10,
    });
    expect(online).toEqual({ value: null, error });
  });

  test("clears an earlier AVD name error if the serial later disappears", async () => {
    let listCalls = 0;
    const error = { message: "console busy", error: new Error("not ready") };
    const listSerialsFn = async () => {
      listCalls++;
      return listed(listCalls === 1 ? ["emulator-5554"] : []);
    };
    const readAvdNameFn = async () => ({ value: null, error });
    const online = await waitForAdbOnline("emulator-5554", 40, {
      listSerialsFn,
      readAvdNameFn,
      pollIntervalMs: 10,
    });
    expect(online).toEqual({ value: null, error: null });
  });

  test("passes remaining budget and signal to probes and caps AVD name timeout", async () => {
    const controller = new AbortController();
    const seenList: { timeoutMs: number; signal?: AbortSignal }[] = [];
    const seenName: { timeoutMs: number; signal?: AbortSignal }[] = [];
    const listSerialsFn = async (options: { timeoutMs: number; signal?: AbortSignal }) => {
      seenList.push(options);
      return listed(["emulator-5554"]);
    };
    const readAvdNameFn = async (
      _serial: string,
      options: { timeoutMs: number; signal?: AbortSignal },
    ) => {
      seenName.push(options);
      return named("Pixel_9");
    };
    const online = await waitForAdbOnline("emulator-5554", 60_000, {
      listSerialsFn,
      readAvdNameFn,
      signal: controller.signal,
    });
    expect(online).toEqual({ value: "Pixel_9", error: null });
    expect(seenList).toHaveLength(1);
    expect(seenList[0]?.signal).toBe(controller.signal);
    expect(seenList[0]?.timeoutMs).toBeGreaterThan(0);
    expect(seenList[0]?.timeoutMs).toBeLessThanOrEqual(60_000);
    expect(seenName).toHaveLength(1);
    expect(seenName[0]?.signal).toBe(controller.signal);
    expect(seenName[0]?.timeoutMs).toBeGreaterThan(0);
    expect(seenName[0]?.timeoutMs).toBeLessThanOrEqual(AVD_NAME_TIMEOUT_MS);
  });

  test("gives up at the deadline when listing hangs", async () => {
    const started = Date.now();
    const online = await waitForAdbOnline("emulator-5554", 40, {
      listSerialsFn: () => new Promise(() => {}),
      pollIntervalMs: 10,
    });
    expect(online).toEqual({ value: null, error: null });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test("gives up at the deadline when reading the AVD name hangs", async () => {
    const started = Date.now();
    const online = await waitForAdbOnline("emulator-5554", 40, {
      listSerialsFn: async () => listed(["emulator-5554"]),
      readAvdNameFn: () => new Promise(() => {}),
      pollIntervalMs: 10,
    });
    expect(online).toEqual({ value: null, error: null });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test("returns clean null when aborted mid-listing even if the listing fails", async () => {
    const controller = new AbortController();
    const error = { message: "aborted", error: new Error("aborted") };
    const listSerialsFn = async () => {
      controller.abort();
      return { value: [], error };
    };
    const online = await waitForAdbOnline("emulator-5554", 1000, {
      listSerialsFn,
      signal: controller.signal,
    });
    expect(online).toEqual({ value: null, error: null });
  });

  test("returns clean null when aborted mid-name-read even if the read rejects", async () => {
    const controller = new AbortController();
    const listSerialsFn = async () => listed(["emulator-5554"]);
    const readAvdNameFn = async () => {
      controller.abort();
      throw new Error("aborted");
    };
    const online = await waitForAdbOnline("emulator-5554", 1000, {
      listSerialsFn,
      readAvdNameFn,
      signal: controller.signal,
    });
    expect(online).toEqual({ value: null, error: null });
  });

  test("returns clean null immediately when aborted during the poll sleep", async () => {
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 15);
    const online = await waitForAdbOnline("emulator-5554", 5_000, {
      listSerialsFn: async () => listed([]),
      pollIntervalMs: 5_000,
      signal: controller.signal,
    });
    expect(online).toEqual({ value: null, error: null });
    expect(Date.now() - started).toBeLessThan(500);
  });
});

// Fake SDK matching list-devices.test.ts: a POSIX shell script on POSIX and a
// Bun-compiled adb.exe on Windows, plus a working avdmanager so failures come
// from the device-inspection bugs rather than a missing SDK tool.
const FAKE_ADB_SH = `#!/bin/sh
args="$*"
if [ -n "$FAKE_ADB_LOG_FILE" ]; then
  printf '%s\\n' "$args" >> "$FAKE_ADB_LOG_FILE"
fi
case "$FAKE_ADB_MODE:$args" in
  "unrelated-failures:devices -l")
    printf 'List of devices attached\\nembedded-01 device\\n127.0.0.1:5555 device\\nemulator-5554 device\\n'
    ;;
  "unrelated-failures:-s embedded-01 shell getprop"|"becomes-online:-s embedded-01 shell getprop")
    printf 'getprop: not found\\n' >&2
    exit 127
    ;;
  "unrelated-failures:-s 127.0.0.1:5555 shell getprop"|"unrelated-failures:-s emulator-5554 shell getprop"|"ko-reply:-s emulator-5554 shell getprop"|"becomes-online:-s emulator-5554 shell getprop")
    printf '[ro.kernel.qemu]: [1]\\n'
    ;;
  "unrelated-failures:-s 127.0.0.1:5555 emu avd name")
    exit 1
    ;;
  "unrelated-failures:-s emulator-5554 emu avd name"|"becomes-online:-s emulator-5554 emu avd name")
    printf 'Pixel_9\\nOK\\n'
    ;;
  "ko-reply:devices -l")
    printf 'List of devices attached\\nemulator-5554 device\\n'
    ;;
  "ko-reply:-s emulator-5554 emu avd name")
    printf 'KO: console not ready\\n'
    ;;
  "becomes-online:devices -l")
    count=0
    if [ -f "$FAKE_ADB_POLL_FILE" ]; then
      count=$(cat "$FAKE_ADB_POLL_FILE")
    fi
    count=$((count + 1))
    printf '%s' "$count" > "$FAKE_ADB_POLL_FILE"
    if [ "$count" -eq 1 ]; then
      printf 'List of devices attached\\nembedded-01 device\\n'
    else
      printf 'List of devices attached\\nembedded-01 device\\nemulator-5554 device\\n'
    fi
    ;;
  *)
    exit 1
    ;;
esac
`;

const FAKE_ADB_TS = `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2).join(" ");
const logFile = process.env.FAKE_ADB_LOG_FILE;
if (logFile) appendFileSync(logFile, args + "\\n");

const mode = process.env.FAKE_ADB_MODE ?? "";
const key = mode + ":" + args;
if (key === "unrelated-failures:devices -l") {
  process.stdout.write("List of devices attached\\nembedded-01 device\\n127.0.0.1:5555 device\\nemulator-5554 device\\n");
} else if (
  key === "unrelated-failures:-s embedded-01 shell getprop" ||
  key === "becomes-online:-s embedded-01 shell getprop"
) {
  process.stderr.write("getprop: not found\\n");
  process.exit(127);
} else if (
  key === "unrelated-failures:-s 127.0.0.1:5555 shell getprop" ||
  key === "unrelated-failures:-s emulator-5554 shell getprop" ||
  key === "ko-reply:-s emulator-5554 shell getprop" ||
  key === "becomes-online:-s emulator-5554 shell getprop"
) {
  process.stdout.write("[ro.kernel.qemu]: [1]\\n");
} else if (key === "unrelated-failures:-s 127.0.0.1:5555 emu avd name") {
  process.exit(1);
} else if (
  key === "unrelated-failures:-s emulator-5554 emu avd name" ||
  key === "becomes-online:-s emulator-5554 emu avd name"
) {
  process.stdout.write("Pixel_9\\nOK\\n");
} else if (key === "ko-reply:devices -l") {
  process.stdout.write("List of devices attached\\nemulator-5554 device\\n");
} else if (key === "ko-reply:-s emulator-5554 emu avd name") {
  process.stdout.write("KO: console not ready\\n");
} else if (key === "becomes-online:devices -l") {
  const pollFile = process.env.FAKE_ADB_POLL_FILE!;
  const count = (existsSync(pollFile) ? Number(readFileSync(pollFile, "utf8")) : 0) + 1;
  writeFileSync(pollFile, String(count));
  if (count === 1) {
    process.stdout.write("List of devices attached\\nembedded-01 device\\n");
  } else {
    process.stdout.write("List of devices attached\\nembedded-01 device\\nemulator-5554 device\\n");
  }
} else {
  process.exit(1);
}
`;

const isWindows = process.platform === "win32";

describe("waitForAdbOnline with the default adb lookup", () => {
  let sdk = "";
  let logFile = "";
  let pollFile = "";
  let savedHome: string | undefined;
  let savedMode: string | undefined;
  let savedLogFile: string | undefined;
  let savedPollFile: string | undefined;

  function writeFakeAdb(platformTools: string): void {
    if (!isWindows) {
      const adb = join(platformTools, "adb");
      writeFileSync(adb, FAKE_ADB_SH);
      chmodSync(adb, 0o755);
      return;
    }
    const source = join(sdk, "fake-adb.ts");
    writeFileSync(source, FAKE_ADB_TS);
    const build = Bun.spawnSync([
      process.execPath,
      "build",
      "--compile",
      source,
      "--outfile",
      join(platformTools, "adb.exe"),
    ]);
    if (build.exitCode !== 0) throw new Error(`Could not build fake adb.exe: ${build.stderr}`);
  }

  function writeFakeAvdmanager(bin: string): void {
    if (isWindows) {
      writeFileSync(join(bin, "avdmanager.bat"), "@echo off\r\nexit /b 0\r\n");
      return;
    }
    const avdmanager = join(bin, "avdmanager");
    writeFileSync(avdmanager, "#!/bin/sh\nexit 0\n");
    chmodSync(avdmanager, 0o755);
  }

  function readLoggedCalls(): string[] {
    return readFileSync(logFile, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.length > 0);
  }

  beforeAll(() => {
    sdk = mkdtempSync(join(tmpdir(), "hub-wait-online-sdk-"));
    logFile = join(sdk, "adb.log");
    pollFile = join(sdk, "adb.poll");
    const platformTools = join(sdk, "platform-tools");
    const bin = join(sdk, "cmdline-tools", "latest", "bin");
    mkdirSync(platformTools);
    mkdirSync(bin, { recursive: true });
    writeFakeAdb(platformTools);
    writeFakeAvdmanager(bin);

    savedHome = process.env.ANDROID_HOME;
    savedMode = process.env.FAKE_ADB_MODE;
    savedLogFile = process.env.FAKE_ADB_LOG_FILE;
    savedPollFile = process.env.FAKE_ADB_POLL_FILE;
    process.env.ANDROID_HOME = sdk;
    process.env.FAKE_ADB_LOG_FILE = logFile;
    process.env.FAKE_ADB_POLL_FILE = pollFile;
    clearSdkRootsCache();
  }, 60_000);

  beforeEach(() => {
    writeFileSync(logFile, "");
    rmSync(pollFile, { force: true });
  });

  afterAll(() => {
    const restore = (name: string, value: string | undefined) => {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    };
    restore("ANDROID_HOME", savedHome);
    restore("FAKE_ADB_MODE", savedMode);
    restore("FAKE_ADB_LOG_FILE", savedLogFile);
    restore("FAKE_ADB_POLL_FILE", savedPollFile);
    clearSdkRootsCache();
    rmSync(sdk, { recursive: true, force: true });
  });

  test("ignores unrelated devices that fail getprop or emu avd name", async () => {
    process.env.FAKE_ADB_MODE = "unrelated-failures";
    const online = await waitForAdbOnline("emulator-5554", 5_000, { pollIntervalMs: 10 });
    expect(online).toEqual({ value: "Pixel_9", error: null });
    expect(readLoggedCalls()).toEqual(["devices -l", "-s emulator-5554 emu avd name"]);
  });

  test("keeps polling when an unrelated device fails before the target appears", async () => {
    process.env.FAKE_ADB_MODE = "becomes-online";
    const online = await waitForAdbOnline("emulator-5554", 5_000, { pollIntervalMs: 10 });
    expect(online).toEqual({ value: "Pixel_9", error: null });
    expect(readLoggedCalls().some((args) => args.includes("getprop"))).toBe(false);
  });

  test("does not fall back to the serial when emu avd name replies KO", async () => {
    process.env.FAKE_ADB_MODE = "ko-reply";
    const online = await waitForAdbOnline("emulator-5554", 120, { pollIntervalMs: 10 });
    expect(online.value).toBeNull();
    expect(online.error).not.toBeNull();
  });
});

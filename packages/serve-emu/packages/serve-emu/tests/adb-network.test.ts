import { expect, test } from "bun:test";
import {
  getNetworkBandwidth,
  getNetworkStatus,
  parseNetworkBandwidthStatus,
  setNetworkBandwidth,
} from "../src/adb.ts";
import type { execText } from "../src/exec.ts";

type Deferred<T> = {
  promise: Promise<T>;
  resolve(value: T): void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("getNetworkStatus reads Wi-Fi and mobile settings concurrently", async () => {
  const wifi = deferred<string>();
  const mobile = deferred<string>();
  const calls: string[] = [];
  const runExec = (async (_cmd, args) => {
    const setting = args.at(-1)!;
    calls.push(setting);
    const stdout = await (setting === "wifi_on" ? wifi.promise : mobile.promise);
    return {
      status: 0,
      signal: null,
      stdout,
      stderr: "",
      timedOut: false,
      error: null,
    };
  }) as typeof execText;

  const status = getNetworkStatus("emulator-5554", runExec);
  await Promise.resolve();
  expect(calls).toEqual(["wifi_on", "mobile_data"]);

  mobile.resolve("0\n");
  wifi.resolve("1\n");
  expect(await status).toEqual({
    enabled: true,
    wifi: "enabled",
    mobileData: "disabled",
    raw: { wifi: "1", mobileData: "0" },
  });
});

test("parseNetworkBandwidthStatus converts bits/s to kbps and treats 0 as unlimited", () => {
  expect(
    parseNetworkBandwidthStatus(
      "Current network status:\n  download speed: 5000000 bits/s (625.0 KB/s)\n  upload speed: 1000000 bits/s (125.0 KB/s)\nOK\n",
    ),
  ).toEqual({
    downKbps: 5000,
    upKbps: 1000,
    raw: "Current network status:\n  download speed: 5000000 bits/s (625.0 KB/s)\n  upload speed: 1000000 bits/s (125.0 KB/s)\nOK",
  });

  expect(
    parseNetworkBandwidthStatus(
      "Current network status:\n  download speed: 0 bits/s (0.0 KB/s)\n  upload speed: 0 bits/s (0.0 KB/s)\nOK\n",
    ),
  ).toMatchObject({ downKbps: null, upKbps: null });

  expect(() => parseNetworkBandwidthStatus("unexpected output")).toThrow("missing download speed");
  expect(() =>
    parseNetworkBandwidthStatus(
      "Current network status:\n  download speed: -1294967296 bits/s\n  upload speed: 0 bits/s\nOK\n",
    ),
  ).toThrow("invalid download speed");
});

test("setNetworkBandwidth passes <up>:<down> to adb emu network speed and reads back status", async () => {
  const invocations: string[][] = [];
  const runExec = (async (_cmd, args) => {
    invocations.push(args);
    const stdout = args.includes("status")
      ? "Current network status:\n  download speed: 2500000 bits/s (312.5 KB/s)\n  upload speed: 750000 bits/s (93.8 KB/s)\nOK\n"
      : "OK\n";
    return { status: 0, signal: null, stdout, stderr: "", timedOut: false, error: null };
  }) as typeof execText;

  const result = await setNetworkBandwidth(
    "emulator-5554",
    { downKbps: 2500, upKbps: 750 },
    runExec,
  );
  expect(invocations).toEqual([
    ["-s", "emulator-5554", "emu", "network", "speed", "750:2500"],
    ["-s", "emulator-5554", "emu", "network", "status"],
  ]);
  expect(result).toMatchObject({ downKbps: 2500, upKbps: 750 });
});

test("setNetworkBandwidth preserves omitted direction by reading current status first", async () => {
  const invocations: string[][] = [];
  let statusReads = 0;
  const runExec = (async (_cmd, args) => {
    invocations.push(args);
    const stdout = args.includes("status")
      ? statusReads++ === 0
        ? "Current network status:\n  download speed: 2500000 bits/s\n  upload speed: 750000 bits/s\nOK\n"
        : "Current network status:\n  download speed: 1000000 bits/s\n  upload speed: 750000 bits/s\nOK\n"
      : "OK\n";
    return { status: 0, signal: null, stdout, stderr: "", timedOut: false, error: null };
  }) as typeof execText;

  const result = await setNetworkBandwidth("emulator-5554", { downKbps: 1000 }, runExec);
  expect(invocations).toEqual([
    ["-s", "emulator-5554", "emu", "network", "status"],
    ["-s", "emulator-5554", "emu", "network", "speed", "750:1000"],
    ["-s", "emulator-5554", "emu", "network", "status"],
  ]);
  expect(result).toMatchObject({ downKbps: 1000, upKbps: 750 });
});

test("setNetworkBandwidth resets to full when both limits are null, rejects non-emulators and invalid inputs, and surfaces adb/KO errors", async () => {
  const invocations: string[][] = [];
  const okExec = (async (_cmd, args) => {
    invocations.push(args);
    const stdout = args.includes("status")
      ? "Current network status:\n  download speed: 0 bits/s (0.0 KB/s)\n  upload speed: 0 bits/s (0.0 KB/s)\nOK\n"
      : "OK\n";
    return { status: 0, signal: null, stdout, stderr: "", timedOut: false, error: null };
  }) as typeof execText;

  expect(
    await setNetworkBandwidth("emulator-5554", { downKbps: null, upKbps: null }, okExec),
  ).toMatchObject({ downKbps: null, upKbps: null });
  expect(invocations[0]).toEqual(["-s", "emulator-5554", "emu", "network", "speed", "full"]);

  await expect(getNetworkBandwidth("R5CT1234567", okExec)).rejects.toThrow(
    "only supported for Android Emulators",
  );
  await expect(
    setNetworkBandwidth("R5CT1234567", { downKbps: 1000, upKbps: 500 }, okExec),
  ).rejects.toThrow("only supported for Android Emulators");

  await expect(
    setNetworkBandwidth("emulator-5554", { downKbps: -1, upKbps: 500 }, okExec),
  ).rejects.toThrow("downKbps");
  await expect(
    setNetworkBandwidth("emulator-5554", { downKbps: 2_000_001, upKbps: 500 }, okExec),
  ).rejects.toThrow("downKbps");
  await expect(
    setNetworkBandwidth("emulator-5554", { downKbps: 0.0001, upKbps: 500 }, okExec),
  ).rejects.toThrow("downKbps");

  const koExec = (async () => ({
    status: 0,
    signal: null,
    stdout: "KO: invalid speed\n",
    stderr: "",
    timedOut: false,
    error: null,
  })) as typeof execText;
  await expect(getNetworkBandwidth("emulator-5554", koExec)).rejects.toThrow("KO: invalid speed");
  await expect(
    setNetworkBandwidth("emulator-5554", { downKbps: 1000, upKbps: 500 }, koExec),
  ).rejects.toThrow("KO: invalid speed");

  const failExec = (async () => ({
    status: 1,
    signal: null,
    stdout: "",
    stderr: "device offline",
    timedOut: false,
    error: null,
  })) as typeof execText;
  await expect(
    setNetworkBandwidth("emulator-5554", { downKbps: 1000, upKbps: 500 }, failExec),
  ).rejects.toThrow("device offline");
});

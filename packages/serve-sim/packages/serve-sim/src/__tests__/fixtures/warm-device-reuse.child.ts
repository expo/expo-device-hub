import { expect, mock, test } from "bun:test";

const captureModule = await import("../../capabilities/network-capture");

const calls: string[] = [];
let failStop: string | undefined;
let notBooted: string | undefined;
const pendingStops: (() => void)[] = [];
mock.module("../../egress-resources", () => ({ assertNoResidentEgress: () => {} }));
mock.module("../../egress", () => ({ checkResidentEgressBoot: async () => null }));
mock.module("../../device", () => ({
  bootDevice: async () => {},
  shutdownDevice: async () => {},
  confirmDeviceBooted: async (udid: string) => {
    calls.push(`bootstatus ${udid}`);
    if (udid === notBooted) throw new Error("timed out");
  },
}));
mock.module("../../device-session", () => ({
  retireDeviceSession: async (udid: string) => {
    calls.push(`retire ${udid}`);
    await new Promise<void>((resolve) => pendingStops.push(resolve));
  },
}));
mock.module("../../capabilities/network-capture", () => ({
  ...captureModule,
  captureRuntime: { disableForDevice: async () => {} },
}));
mock.module("../../capabilities/runtime/manager", () => ({
  releaseSession: async (udid: string) => {
    if (udid === failStop) throw new Error("shutdown failed");
    calls.push(`shutdown ${udid}`);
  },
  retainCapabilitiesAfterShutdown: async (udid: string) => {
    calls.push(`release-after-shutdown ${udid}`);
  },
}));
const cameraModule = await import("../../capabilities/camera");
mock.module("../../capabilities/camera", () => ({
  ...cameraModule,
  stopCameraHelperDuringShutdown: () => {},
}));
mock.module("../../capabilities/mic", () => ({ stopMicHelperDuringShutdown: () => {} }));
mock.module("../../state", () => ({
  clearServeSimState: (udid: string) => calls.push(`unpublish ${udid}`),
  gridDeviceState: () => ({}),
  writeServeSimState: () => {},
}));
const { prepareDeviceOnce, retireDevicesInBackground } = await import("../../device-lifecycle");

test("a prepared device only passes the boot check again", async () => {
  calls.length = 0;
  const prepared = new Set(["AAAA"]);
  const prepare = mock(async () => {});
  await prepareDeviceOnce("aaaa", prepared, prepare);
  expect(prepare).not.toHaveBeenCalled();
  expect(calls).toEqual(["bootstatus aaaa"]);
});

test("a prepared device that is no longer booted is prepared again", async () => {
  calls.length = 0;
  notBooted = "EEEE";
  try {
    const prepared = new Set(["EEEE"]);
    const prepare = mock(async () => {});
    await prepareDeviceOnce("EEEE", prepared, prepare);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepared.has("EEEE")).toBe(true);
  } finally {
    notBooted = undefined;
  }
});

test("a device is prepared until one preparation succeeds", async () => {
  calls.length = 0;
  const prepared = new Set<string>();
  const failing = mock(async () => {
    throw new Error("loader failed");
  });
  await expect(prepareDeviceOnce("BBBB", prepared, failing)).rejects.toThrow("loader failed");
  expect(prepared.has("BBBB")).toBe(false);
  const prepare = mock(async () => {});
  await prepareDeviceOnce("BBBB", prepared, prepare);
  await prepareDeviceOnce("BBBB", prepared, prepare);
  expect(prepare).toHaveBeenCalledTimes(1);
});

test("other devices are unpublished at once and shut down in the background", async () => {
  calls.length = 0;
  failStop = "CCCC";
  const errors: string[] = [];
  const error = console.error;
  console.error = (message: string) => errors.push(message);
  try {
    const prepared = new Set(["CCCC", "DDDD"]);
    const retirement = retireDevicesInBackground(["CCCC", "DDDD"], 1, prepared);
    expect(calls).toEqual(["unpublish CCCC", "unpublish DDDD"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual(["unpublish CCCC", "unpublish DDDD", "retire CCCC"]);
    expect([...prepared]).toEqual([]);
    // Each shutdown starts only after the previous one finished.
    for (let step = 0; step < 20 && !calls.includes("shutdown DDDD"); step++) {
      pendingStops.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(calls).toContain("shutdown DDDD");
    expect(await retirement).toEqual([expect.objectContaining({ message: "shutdown failed" })]);
    expect(errors.join("\n")).toContain("Could not shut down Simulator CCCC: shutdown failed");
  } finally {
    console.error = error;
    failStop = undefined;
  }
});

test("other devices are unpublished at once but shut down only after a running warmup", async () => {
  calls.length = 0;
  let finishWarmup = () => {};
  const warmup = new Promise<void>((resolve) => {
    finishWarmup = resolve;
  });
  const retirement = retireDevicesInBackground(["FFFF"], 1, new Set(), warmup);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(calls).toEqual(["unpublish FFFF"]);
  finishWarmup();
  for (let step = 0; step < 20 && !calls.includes("shutdown FFFF"); step++) {
    pendingStops.shift()?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  await retirement;
  // stopDeviceInProcess also clears the state at its end.
  expect(calls).toEqual(["unpublish FFFF", "retire FFFF", "shutdown FFFF", "unpublish FFFF"]);
});

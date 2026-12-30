import type { AppleDevice } from "@expo/hub-apple-utils";
import { expect, test } from "bun:test";

import { listIosSimulators } from "../devices";

function simulator(udid: string, overrides: Partial<AppleDevice> = {}): AppleDevice {
  return {
    udid,
    name: udid,
    state: "Shutdown",
    isAvailable: true,
    deviceTypeIdentifier: null,
    dataPath: null,
    lastUsedAt: null,
    lastBootedAt: null,
    runtimeIdentifier: "com.apple.CoreSimulator.SimRuntime.iOS-27-3",
    platform: "iOS",
    osVersion: "27.3",
    ...overrides,
  };
}

test("lists available simulators that have never been booted", async () => {
  const { devices, error } = await listIosSimulators(async () => ({
    value: [
      simulator("used", { lastBootedAt: 1234 }),
      simulator("never-booted"),
      simulator("no-runtime", { isAvailable: false }),
      simulator("watch", { platform: "watchOS" }),
    ],
    error: null,
  }));

  expect(error).toBeNull();
  expect(devices.map(({ id, booted, lastUsedAt }) => ({ id, booted, lastUsedAt }))).toEqual([
    { id: "used", booted: false, lastUsedAt: 1234 },
    { id: "never-booted", booted: false, lastUsedAt: undefined },
  ]);
});

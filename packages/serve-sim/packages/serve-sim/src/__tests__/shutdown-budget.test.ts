import { expect, test } from "bun:test";

import {
  waitForLaunchUpdates,
  withLaunchStateLock,
  withLaunchStateLockSync,
} from "../capabilities/runtime/lock";
import { runShutdownSteps } from "../shutdown-budget";
import { useTempStateDir } from "./helpers";

test("disarms when capture teardown stalls past its deadline", async () => {
  const order: string[] = [];
  const started = Date.now();
  await runShutdownSteps({
    stopCapture: () => new Promise(() => order.push("capture")),
    disarm: async () => void order.push("disarm"),
    captureTimeoutMs: 100,
  });
  expect(order).toEqual(["capture", "disarm"]);
  expect(Date.now() - started).toBeLessThan(350);
});

test("waits for capability teardown to release the device lock before returning", async () => {
  const state = useTempStateDir();
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const shutdown = runShutdownSteps({
    stopCapture: async () => {},
    disarm: () =>
      withLaunchStateLock("fixture-device", async () => {
        entered.resolve();
        await finish.promise;
      }),
    captureTimeoutMs: 12,
  });
  try {
    const result = await Promise.race([
      shutdown.then(() => "returned"),
      entered.promise.then(() => Bun.sleep(50)).then(() => "waiting"),
    ]);
    expect(result).toBe("waiting");
    finish.resolve();
    await shutdown;
    expect(withLaunchStateLockSync("fixture-device", () => "free", 0)).toBe("free");
  } finally {
    finish.resolve();
    try {
      await shutdown.catch(() => {});
      await waitForLaunchUpdates();
    } finally {
      state.restore();
    }
  }
});

test("disarms after a failed capture teardown", async () => {
  let disarmed = false;
  await runShutdownSteps({
    stopCapture: async () => {
      throw new Error("teardown failed");
    },
    disarm: async () => void (disarmed = true),
    captureTimeoutMs: 100,
  });
  expect(disarmed).toBe(true);
});

test("leaves no timer running once both steps finish early", async () => {
  const originalSet = globalThis.setTimeout;
  const originalClear = globalThis.clearTimeout;
  const live = new Set<unknown>();
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    const id = originalSet(() => {
      live.delete(id);
      fn();
    }, ms);
    live.add(id);
    return id;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    live.delete(id);
    originalClear(id);
  }) as typeof clearTimeout;
  try {
    await runShutdownSteps({
      stopCapture: async () => {},
      disarm: async () => {},
      captureTimeoutMs: 30_000,
    });
    expect(live.size).toBe(0);
  } finally {
    globalThis.setTimeout = originalSet;
    globalThis.clearTimeout = originalClear;
  }
});

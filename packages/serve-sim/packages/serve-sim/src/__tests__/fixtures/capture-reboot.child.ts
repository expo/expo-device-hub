import { capabilityHarness } from "../../capabilities/network-capture/__tests__/capability-harness";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { useTempStateDir } from "../helpers";
import { rebootWithCapture } from "../../capabilities/network-capture/reboot";
import { createCaptureRuntime } from "../../capabilities/network-capture/runtime";
import { type CaptureProxy } from "../../capabilities/network-capture/mitm-engine";
import { writeLaunchState } from "../../capabilities/runtime/state";

const UDID = "ABCD1234-0000-0000-0000-0000000000EF";
const CA_PEM = "-----BEGIN CERTIFICATE-----\nfake\n-----END CERTIFICATE-----\n";

function harness() {
  const calls: string[] = [];
  const runtime = createCaptureRuntime({
    startProxy: async () => {
      calls.push("proxy-started");
      return {
        address: "127.0.0.1:9123",
        portFile: "/tmp/fake-confdir/proxy-port",
        caPem: async () => CA_PEM,
        setFields: () => {},
        close: async () => void calls.push("proxy-closed"),
      } as CaptureProxy;
    },
    trustCa: async () => void calls.push("trusted"),
    dylib: () => "/fake/libSimNetProxy.dylib",
    configure: capabilityHarness({
      publish: async () => void calls.push("injected"),
      remove: async () => void calls.push("injection-cleared"),
    }),
    writeDiskArtifacts: false,
  });
  const deps = {
    runtime,
    closeSession: (_udid: string) => void calls.push("session-closed"),
    shutdown: async (_udid: string) => void calls.push("device-shutdown"),
    boot: async (_udid: string) => void calls.push("device-booted"),
    rearm: async (_udid: string) => void calls.push("capabilities-rearmed"),
  };
  return { runtime, deps, calls };
}

let tempState: ReturnType<typeof useTempStateDir>;
beforeAll(() => {
  tempState = useTempStateDir();
});
afterAll(() => {
  tempState.restore();
});

describe("rebootWithCapture", () => {
  test("resident egress refuses reboot before capture or device changes", async () => {
    const privateState = useTempStateDir();
    const { runtime, deps, calls } = harness();
    try {
      await runtime.enableForDevice(UDID);
      calls.length = 0;
      const before = runtime.metaFor(UDID);
      writeLaunchState(UDID, {
        launchArgs: [],
        capabilities: {
          egressGuard: {
            name: "egressGuard",
            dylib: "/resident/guard.dylib",
            env: { SERVE_SIM_EGRESS_POLICY_FILE: "/resident/policy" },
            scope: "allProcesses",
            loadPhase: "startup",
            ownerPid: null,
            bundleId: null,
            resident: { boot: { pid: 123, startedAt: "1720000000:42" }, warmupPolicy: "block" },
          },
        },
      });
      const refusal =
        "Capture reboot is unavailable while resident egress is enrolled; preserve its boot and guard.";
      await expect(rebootWithCapture(UDID, true, deps)).rejects.toThrow(refusal);
      const { runHostActionAsync } = await import("../../host-actions");
      const result = await runHostActionAsync(
        { action: "capture.reboot", params: { udid: UDID, enabled: true } },
        "true",
      );
      expect(result).toEqual({
        stdout: "",
        stderr: `Could not reboot the device: ${refusal}`,
        exitCode: 1,
      });
      expect(calls).toEqual([]);
      expect(runtime.metaFor(UDID)).toEqual(before);
    } finally {
      privateState.restore();
    }
  });

  test("starts the new session with the fields the panel chose", async () => {
    const { runtime, deps } = harness();
    const meta = await rebootWithCapture(UDID, /* enabled */ true, deps, [
      "header",
      "request-body",
    ]);
    expect(meta.fields).toEqual(["header", "request-body"]);
    expect(runtime.metaFor(UDID).fields).toEqual(["header", "request-body"]);
  });

  test("reboots and comes back capturing", async () => {
    const { deps, calls } = harness();

    const meta = await rebootWithCapture(UDID, /* enabled */ true, deps);

    expect(meta.attachment).toBe("capturing");
    // The injection has to be applied to the boot that will run the apps, so it comes after the reboot.
    expect(calls).toEqual([
      "injection-cleared",
      "session-closed",
      "device-shutdown",
      "device-booted",
      "capabilities-rearmed",
      "proxy-started",
      "trusted",
      "injected",
    ]);
  });

  test("tears the old session down before the device restarts", async () => {
    const { runtime, deps, calls } = harness();
    await runtime.enableForDevice(UDID);
    calls.length = 0;

    await rebootWithCapture(UDID, /* enabled */ true, deps);

    // Leaving the previous injection set would point the new boot's apps at a dead port.
    expect(calls.indexOf("injection-cleared")).toBeLessThan(calls.indexOf("device-shutdown"));
    expect(calls.indexOf("proxy-closed")).toBeLessThan(calls.indexOf("device-booted"));
  });

  test("closes the preview session before the device shuts down, with capture on or off", async () => {
    // The preview's shutdown control does the same: a session kept across the reboot holds the
    // previous boot's CoreDevice and HID state, so Duo taps would stop reaching the app.
    for (const enabled of [true, false]) {
      const { deps, calls } = harness();
      await rebootWithCapture(UDID, enabled, deps);
      expect(calls.filter((call) => call === "session-closed")).toHaveLength(1);
      expect(calls.indexOf("session-closed")).toBeLessThan(calls.indexOf("device-shutdown"));
    }
  });

  test("reboots into a clean device when capture is turned off", async () => {
    const { runtime, deps, calls } = harness();
    await runtime.enableForDevice(UDID);
    calls.length = 0;

    const meta = await rebootWithCapture(UDID, /* enabled */ false, deps);

    expect(meta.attachment).toBe("not-enabled");
    expect(calls).not.toContain("injected");
    expect(runtime.storeFor(UDID)).toBeNull();
  });

  test("keeps the explicit device choice across reconnects regardless of the startup default", async () => {
    const { runtime, deps } = harness();
    expect(runtime.shouldCaptureDevice(UDID, true)).toBe(true);
    expect(runtime.shouldCaptureDevice(UDID, false)).toBe(false);
    await rebootWithCapture(UDID, true, deps);
    expect(runtime.shouldCaptureDevice(UDID, false)).toBe(true);
    await rebootWithCapture(UDID, false, deps);
    expect(runtime.shouldCaptureDevice(UDID, true)).toBe(false);
    expect(runtime.shouldCaptureDevice("OTHER", true)).toBe(true);
  });

  test("keeps the requested choice and offers recovery when boot fails after shutdown", async () => {
    const { runtime, deps } = harness();
    const boot = async () => {
      throw new Error("bootstatus timed out");
    };
    await expect(rebootWithCapture(UDID, true, { ...deps, boot })).rejects.toThrow(
      "bootstatus timed out\nThe device may now be shut down. Boot it from the sidebar and try again.",
    );
    expect(runtime.shouldCaptureDevice(UDID, false)).toBe(true);
  });

  test("reports a shutdown failure without a boot recovery hint", async () => {
    const { deps, calls } = harness();
    const shutdown = async () => {
      throw new Error("shutdown failed");
    };
    await expect(rebootWithCapture(UDID, true, { ...deps, shutdown })).rejects.toThrow(
      /^shutdown failed$/,
    );
    expect(calls).not.toContain("device-booted");
  });

  test("joins a reboot already running instead of starting a competing one", async () => {
    const { runtime, deps, calls } = harness();
    let releaseBoot = () => {};
    const slowBoot = new Promise<void>((resolve) => {
      releaseBoot = resolve;
    });

    const first = rebootWithCapture(UDID, true, {
      ...deps,
      boot: async () => {
        calls.push("device-booted");
        expect(runtime.shouldCaptureDevice(UDID, true)).toBe(false);
        await slowBoot;
      },
    });
    const second = rebootWithCapture(UDID, true, deps);
    releaseBoot();
    const [a, b] = await Promise.all([first, second]);

    // Interleaving a shutdown with a boot would leave the device in neither state.
    expect(calls.filter((call) => call === "device-shutdown")).toHaveLength(1);
    expect(calls.filter((call) => call === "device-booted")).toHaveLength(1);
    expect(a).toBe(b);
  });

  test("joins a running reboot only when it keeps the same fields, in any order", async () => {
    const { runtime, deps, calls } = harness();
    let releaseBoot = () => {};
    const slowBoot = new Promise<void>((resolve) => {
      releaseBoot = resolve;
    });
    const slowDeps = {
      ...deps,
      boot: async () => {
        calls.push("device-booted");
        await slowBoot;
      },
    };

    const first = rebootWithCapture(UDID, true, slowDeps, ["header", "query"]);
    const sameFields = rebootWithCapture(UDID, true, deps, ["query", "header"]);
    const otherFields = rebootWithCapture(UDID, true, deps, ["response-body"]);
    releaseBoot();
    const [a, b, c] = await Promise.all([first, sameFields, otherFields]);

    expect(a).toBe(b);
    expect(a.fields).toEqual(["header", "query"]);
    // Joining would report success with the first request's fields.
    expect(c.fields).toEqual(["response-body"]);
    expect(runtime.metaFor(UDID).fields).toEqual(["response-body"]);
    expect(calls.filter((call) => call === "device-booted")).toHaveLength(2);
  });

  test("joins when one request names the server's default fields and the other omits them", async () => {
    const { runtime, deps, calls } = harness();
    runtime.setFields(["query"]);
    let releaseBoot = () => {};
    const slowBoot = new Promise<void>((resolve) => {
      releaseBoot = resolve;
    });

    const implicit = rebootWithCapture(UDID, true, {
      ...deps,
      boot: async () => {
        calls.push("device-booted");
        await slowBoot;
      },
    });
    const explicit = rebootWithCapture(UDID, true, deps, ["query"]);
    releaseBoot();
    const [a, b] = await Promise.all([implicit, explicit]);

    expect(a).toBe(b);
    expect(a.fields).toEqual(["query"]);
    expect(calls.filter((call) => call === "device-booted")).toHaveLength(1);
  });

  test("does not join an opposite-intent reboot; runs after it finishes", async () => {
    const { deps, calls } = harness();
    let releaseBoot = () => {};
    const slowBoot = new Promise<void>((resolve) => {
      releaseBoot = resolve;
    });

    const enable = rebootWithCapture(UDID, true, {
      ...deps,
      boot: async () => {
        calls.push("boot-enable");
        await slowBoot;
      },
    });
    // Opposite intent must not share the enable promise.
    const disablePromise = rebootWithCapture(UDID, false, {
      ...deps,
      boot: async () => {
        calls.push("boot-disable");
      },
    });
    releaseBoot();
    const [enabledMeta, disabledMeta] = await Promise.all([enable, disablePromise]);

    expect(enabledMeta.attachment).toBe("capturing");
    expect(disabledMeta.attachment).toBe("not-enabled");
    expect(calls.filter((call) => call === "boot-enable")).toHaveLength(1);
    expect(calls.filter((call) => call === "boot-disable")).toHaveLength(1);
  });

  test("lets a newer request win over a reboot queued before it", async () => {
    const { deps, calls } = harness();
    let releaseBoot = () => {};
    const slowBoot = new Promise<void>((resolve) => {
      releaseBoot = resolve;
    });
    const enableDeps = {
      ...deps,
      boot: async () => {
        calls.push("boot-enable");
        await slowBoot;
      },
    };

    const first = rebootWithCapture(UDID, true, enableDeps);
    const disable = rebootWithCapture(UDID, false, {
      ...deps,
      boot: async () => void calls.push("boot-disable"),
    });
    const latest = rebootWithCapture(UDID, true, enableDeps);
    releaseBoot();
    const [, disabledMeta, latestMeta] = await Promise.all([first, disable, latest]);

    expect(latestMeta.attachment).toBe("capturing");
    expect(disabledMeta.attachment).toBe("capturing");
    expect(calls).not.toContain("boot-disable");
  });

  test("reports a capture that could not start on the new boot", async () => {
    const { calls } = harness();
    const runtime = createCaptureRuntime({
      startProxy: async () => {
        throw new Error("mitmproxy is not installed");
      },
      trustCa: async () => {},
      dylib: () => "/fake/libSimNetProxy.dylib",
      configure: capabilityHarness(),
      writeDiskArtifacts: false,
    });

    const meta = await rebootWithCapture(UDID, /* enabled */ true, {
      runtime,
      shutdown: async () => void calls.push("device-shutdown"),
      boot: async () => void calls.push("device-booted"),
      rearm: async () => {},
    });

    // The device did reboot; only capture failed, and the reason has to survive.
    expect(calls).toEqual(["device-shutdown", "device-booted"]);
    expect(meta.attachment).toBe("failed");
    expect(meta.attachError).toContain("mitmproxy is not installed");
  });

  test("re-arms capabilities even when capture is turned off", async () => {
    const { deps, calls } = harness();

    await rebootWithCapture(UDID, /* enabled */ false, deps);

    expect(calls).toEqual([
      "injection-cleared",
      "session-closed",
      "device-shutdown",
      "device-booted",
      "capabilities-rearmed",
    ]);
  });

  test("leaves a device this process never armed alone", async () => {
    const { deps, calls } = harness();
    const { rearm: _ignored, ...withoutRearm } = deps;

    await rebootWithCapture(UDID, /* enabled */ true, withoutRearm);

    // The real default runs here; an unarmed device must not gain a loader from a capture reboot.
    expect(calls).not.toContain("capabilities-rearmed");
    expect(existsSync(join(tempState.dir, `launch-${UDID}.json`))).toBe(false);
  });
});

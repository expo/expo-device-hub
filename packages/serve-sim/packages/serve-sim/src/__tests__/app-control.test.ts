import { expect, test } from "bun:test";
import { homedir } from "os";
import { isAppRunningInLaunchctlList } from "../app-launch-host";
import { runHostActionAsync } from "../host-actions";
import { UDID, withShimsAsync } from "./helpers";

const act = (action: string, params: Record<string, unknown> = {}) =>
  runHostActionAsync(
    { action, params: { udid: UDID, bundleId: "com.example.seed", ...params } },
    "serve-sim",
  );

test("deep-link failures are reported with redacted host paths", async () => {
  await withShimsAsync(
    { xcrun: `#!/bin/sh\nprintf '%s' '${homedir()}/private-link failed' >&2\nexit 1\n` },
    async () => {
      const result = await act("app.openUrl", { url: "seed-fixture://setup" });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("failed");
      expect(result.stderr).not.toContain(homedir());
    },
  );
});

test("app controls reject device aliases and invalid URLs before executing", async () => {
  for (const action of ["app.stop", "app.openUrl"]) {
    await expect(act(action, { udid: "booted", url: "seed://setup" })).rejects.toThrow();
  }
  for (const url of ["invalid", "seed://setup\0", "seed://" + "a".repeat(8192)]) {
    await expect(act("app.openUrl", { url })).rejects.toThrow();
  }
});

test("app.stop honors ignoreNotRunning when simctl terminate fails for a stopped app", async () => {
  const shim = [
    "#!/bin/sh",
    'if [ "$2" = "terminate" ]; then',
    '  printf "An error was encountered processing the command (domain=NSPOSIXErrorDomain, code=3):\\nThe request to terminate \\"com.example.seed\\" failed.\\n" >&2',
    "  exit 3",
    "fi",
    'if [ "$2" = "spawn" ] && [ "$4" = "launchctl" ]; then',
    '  printf "PID\\tStatus\\tLabel\\n123\\t0\\tcom.apple.SpringBoard\\n"',
    "  exit 0",
    "fi",
    "exit 1",
  ].join("\n");
  await withShimsAsync({ xcrun: shim }, async () => {
    const strict = await act("app.stop");
    expect(strict.exitCode).toBe(1);

    const idempotent = await act("app.stop", { ignoreNotRunning: true });
    expect(idempotent.exitCode).toBe(0);
  });
});

test("isAppRunningInLaunchctlList matches exact bundle IDs with numeric PIDs", () => {
  const table = [
    "PID\tStatus\tLabel",
    "94894\t0\tUIKitApplication:com.example.seed.WidgetExtension[7418][rb-legacy]",
    "-\t0\tUIKitApplication:com.example.seed[0903][rb-legacy]",
    "123\t0\tcom.apple.SpringBoard",
  ].join("\n");
  expect(isAppRunningInLaunchctlList(table, "com.example.seed")).toBe(false);
  expect(isAppRunningInLaunchctlList(table, "com.example.seed.WidgetExtension")).toBe(true);
  expect(
    isAppRunningInLaunchctlList(
      "456\t0\tUIKitApplication:com.example.seed[1234]\n",
      "com.example.seed",
    ),
  ).toBe(true);
});

test("app.stop with ignoreNotRunning ignores prefix-colliding extensions, fails when app is still running, and surfaces simulator errors", async () => {
  const prefixCollisionShim = [
    "#!/bin/sh",
    'if [ "$2" = "terminate" ]; then',
    '  printf "found nothing to terminate\\n" >&2',
    "  exit 3",
    "fi",
    'if [ "$2" = "spawn" ] && [ "$4" = "launchctl" ]; then',
    '  printf "PID\\tStatus\\tLabel\\n94894\\t0\\tUIKitApplication:com.example.seed.WidgetExtension[7418][rb-legacy]\\n"',
    "  exit 0",
    "fi",
    "exit 1",
  ].join("\n");
  await withShimsAsync({ xcrun: prefixCollisionShim }, async () => {
    const res = await act("app.stop", { ignoreNotRunning: true });
    expect(res.exitCode).toBe(0);
  });

  const stillRunningShim = [
    "#!/bin/sh",
    'if [ "$2" = "terminate" ]; then',
    '  printf "terminate permission denied\\n" >&2',
    "  exit 1",
    "fi",
    'if [ "$2" = "spawn" ] && [ "$4" = "launchctl" ]; then',
    '  printf "PID\\tStatus\\tLabel\\n999\\t0\\tUIKitApplication:com.example.seed[0903][rb-legacy]\\n"',
    "  exit 0",
    "fi",
    "exit 1",
  ].join("\n");
  await withShimsAsync({ xcrun: stillRunningShim }, async () => {
    const res = await act("app.stop", { ignoreNotRunning: true });
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("Could not stop com.example.seed");
    expect(res.stderr).toContain("terminate permission denied");
    expect(res.stderr).not.toContain("relaunch");
  });

  const badDeviceShim = ["#!/bin/sh", 'printf "Invalid device: %s\\n" "$3" >&2', "exit 149"].join(
    "\n",
  );
  await withShimsAsync({ xcrun: badDeviceShim }, async () => {
    const res = await act("app.stop", { ignoreNotRunning: true });
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("Invalid device");
    expect(res.stderr).not.toContain("Relaunching");
  });
});

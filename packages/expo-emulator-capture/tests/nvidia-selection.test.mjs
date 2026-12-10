import { describe, expect, test } from "bun:test";
import { agentLibraryPath } from "../src/paths.mjs";
import { fileURLToPath } from "node:url";

describe("agent backend selection", () => {
  test("keeps the existing software Linux agent by default", () => {
    expect(agentLibraryPath("linux", {})).toEndWith("/linux-x64/libexpo_emulator_capture.so");
  });
  test("selects the separate NVIDIA agent explicitly", () => {
    expect(agentLibraryPath("linux", { EXPO_EMULATOR_CAPTURE_BACKEND: "nvidia" })).toEndWith(
      "/linux-x64/libexpo_emulator_capture_nvidia.so",
    );
  });
  test("rejects unsupported backends and NVIDIA on Mac", () => {
    expect(() => agentLibraryPath("linux", { EXPO_EMULATOR_CAPTURE_BACKEND: "other" })).toThrow();
    expect(() => agentLibraryPath("darwin", { EXPO_EMULATOR_CAPTURE_BACKEND: "nvidia" })).toThrow();
  });

  test.each([
    ["other", "EXPO_EMULATOR_CAPTURE_BACKEND must be nvidia or unset"],
    ...(process.platform === "darwin" ? [["nvidia", "NVIDIA capture requires Linux x86-64"]] : []),
  ])("launch reports backend %s without an uncaught stack trace", async (backend, message) => {
    const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
    // Backend validation precedes emulator lookup/spawn; this test launches no device.
    const child = Bun.spawn(["node", cli, "launch", "--", "-port", "5554"], {
      env: { ...process.env, EXPO_EMULATOR_CAPTURE_BACKEND: backend },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(status).toBe(1);
    expect(stderr.trim()).toBe(`[expo-emulator-capture] ${message}`);
  });
});

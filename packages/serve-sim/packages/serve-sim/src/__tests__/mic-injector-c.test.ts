import { describe, expect, test } from "bun:test";
import { join } from "path";

// Needs no simulator: the dylib ships for iOS, but the ring reader and the HAL
// hooks are the same code on the host, where the runner gives them a ring in
// memory and a fake HAL. The runner also builds the real dylib, as a release
// build and as a diagnostic build.
const RUNNER = join(import.meta.dir, "../../Sources/SimMicInjector/tests/run.sh");

describe("SimMicInjector C", () => {
  test("ring reader, HAL hooks, and diagnostic gate pass on the host", async () => {
    const proc = Bun.spawn(["bash", RUNNER], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    expect(`${stdout}${stderr}`).not.toContain("FAIL");
    expect(code).toBe(0);
    // The reviewed P1: a 75-80 ms clip at both callback sizes.
    for (const frames of [1024, 2048]) {
      for (const ms of [75, 78, 80]) {
        expect(stdout).toContain(`PASS source-test short-clip ${ms} ${frames}`);
      }
    }
    expect(stdout).toContain("PASS release dylib has no diagnostic overrides");
    expect(stdout).toContain("SimMicInjector tests passed");
  }, 180_000);
});

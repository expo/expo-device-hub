import { expect, test } from "bun:test";
import { runChildSuite } from "./fixtures/run-child-suite";

test("browser microphone capture forwards PCM and releases the microphone", async () => {
  const { exitCode, output } = await runChildSuite("browser-mic.child.ts", {
    timeoutMs: 30_000,
  });
  expect(output).toContain("37 pass");
  expect(exitCode).toBe(0);
}, 40_000);

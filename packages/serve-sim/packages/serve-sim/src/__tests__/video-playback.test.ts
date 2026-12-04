import { expect, test } from "bun:test";
import { runChildSuite } from "./fixtures/run-child-suite";

test("video playback failure paths run in an isolated process", async () => {
  const result = await runChildSuite("video-playback.child.ts", { timeoutMs: 15_000 });
  expect(result.output).toContain("7 pass");
  expect(result.output).toContain("0 fail");
  expect(result.exitCode).toBe(0);
}, 20_000);

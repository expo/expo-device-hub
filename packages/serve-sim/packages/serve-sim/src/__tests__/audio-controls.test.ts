import { expect, test } from "bun:test";
import { runChildSuite } from "./fixtures/run-child-suite";

test("serve-sim audio controls, WebAudio playback, and Duo integration", async () => {
  const result = await runChildSuite("audio-controls.child.tsx", { timeoutMs: 25_000 });
  expect(result.output).toContain("0 fail");
  expect(result.exitCode).toBe(0);
}, 30_000);

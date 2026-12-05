import { expect, test } from "bun:test";
import { runChildSuite } from "./fixtures/run-child-suite";

test("the stale-clock warning follows zone changes and SpringBoard restarts", async () => {
  const { exitCode, output } = await runChildSuite("stale-clock-ui.child.tsx");
  expect(exitCode, output).toBe(0);
  expect(output).toMatch(/\b11 pass\b/);
}, 30_000);

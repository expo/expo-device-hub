import { expect, test } from "bun:test";
import { runChildSuite } from "./fixtures/run-child-suite";

test("a grid stop keeps the mic capability, and a grid start arms it again", async () => {
  const result = await runChildSuite("grid-mic-lifecycle.child.ts");
  expect(result.exitCode, result.output).toBe(0);
  expect(result.output).toContain("6 pass");
}, 60_000);

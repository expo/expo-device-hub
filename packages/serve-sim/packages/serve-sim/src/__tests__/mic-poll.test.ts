import { expect, test } from "bun:test";
import { runChildSuite } from "./fixtures/run-child-suite";

test("the microphone tool sends strict host actions and follows the helper's status", async () => {
  const { exitCode, output } = await runChildSuite("mic-poll.child.ts", { timeoutMs: 30_000 });
  expect(output).toContain("110 pass");
  expect(exitCode).toBe(0);
}, 40_000);

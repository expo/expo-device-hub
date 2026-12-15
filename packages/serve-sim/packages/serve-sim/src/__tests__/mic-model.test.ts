import { expect, test } from "bun:test";
import { runChildSuite } from "./fixtures/run-child-suite";

// @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 12: random event sequences check the invariants of the panel
test("the microphone tool keeps its invariants in fixed and random event sequences", async () => {
  const { exitCode, output } = await runChildSuite("mic-model.child.ts", { timeoutMs: 120_000 });
  expect(output).toContain("40 pass");
  expect(output).toContain("0 fail");
  expect(exitCode).toBe(0);
}, 130_000);

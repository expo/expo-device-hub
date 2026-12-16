import { expect, test } from "bun:test";
import { runChildSuite } from "./fixtures/run-child-suite";

test("reading the Simulator UI settings starts one process at a time, after everyone who shares the read asked", async () => {
  const { exitCode, output } = await runChildSuite("ui-settings-status.child.ts");
  expect(output).toContain("27 pass");
  expect(exitCode).toBe(0);
});

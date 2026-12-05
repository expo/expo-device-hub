import { expect, test } from "bun:test";
import { runChildSuite } from "./fixtures/run-child-suite";

test("ordinary boot commands leave pending and bound resident enrollment unchanged", async () => {
  const { exitCode, output } = await runChildSuite("resident-boot.child.ts");
  expect(exitCode, output).toBe(0);
  expect(output).toContain("7 pass");
}, 60_000);

import { expect, test } from "bun:test";
import { runChildSuite } from "./fixtures/run-child-suite";

test("resident egress preboot preparation and boot lifetime", async () => {
  const result = await runChildSuite("egress-resources.child.ts", { timeoutMs: 90_000 });
  expect(result.exitCode, result.output).toBe(0);
}, 95_000);

import { expect, test } from "bun:test";
import { runChildSuite } from "./fixtures/run-child-suite";

test("keychain middleware policy, setup backoff, and recovery in a child process", async () => {
  const { exitCode, output } = await runChildSuite("middleware-keychain-actions.child.ts", {
    timeoutMs: 20_000,
  });
  expect(exitCode, output).toBe(0);
  expect(output).toContain(
    "(pass) Keychain Controls refuse a cross-origin token-gated preview before setup",
  );
  expect(output).toContain("(pass) a token-gated shared preview waits for Keychain setup");
  expect(output).toContain("(pass) the first Controls action can disable Keychain");
  expect(output).toContain("a failed preview setup refuses actions during backoff and recovers");
}, 30_000);

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { CHROME } from "./browser-e2e";
import { requireE2E } from "./e2e-preconditions";
import { runChildSuite } from "./fixtures/run-child-suite";

const ready = existsSync(CHROME);
requireE2E("select popup layout (requires Chrome)", ready);

test.skipIf(!ready)(
  "the final time-zone option is clickable in short and tall preview panes",
  async () => {
    // The CSS bundle can fail to read a module after other tests have run in this Bun process.
    const { exitCode, output } = await runChildSuite("select-popup-layout.child.ts", {
      timeoutMs: 75_000,
    });
    expect(exitCode, output).toBe(0);
  },
  80_000,
);

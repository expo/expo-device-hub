import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const runner = join(import.meta.dir, "../../Sources/ServeSimEgressGuard/tests/run.py");

test.skipIf(process.platform !== "darwin")(
  "resident guard passes the native host behavior suite",
  () => {
    const work = mkdtempSync(join(tmpdir(), "serve-sim-egress-behavior-"));
    try {
      const stdout = execFileSync(
        "python3",
        [runner, "--skip-benchmark", "--evidence", join(work, "evidence")],
        { encoding: "utf8", timeout: 90_000 },
      );
      expect(JSON.parse(stdout).status).toBe("PASS_BEHAVIOR_ONLY");
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  },
  95_000,
);

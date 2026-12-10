import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { HOST_TIME_ZONE } from "../time-zone";
import { normalizeMacTimeZone } from "../time-zone-database";

describe("normalizeMacTimeZone", () => {
  test.each(["Asia/Kolkata", "Europe/Kyiv", "asia/tokyo", "America/New_York"])(
    "takes %p from the Mac's tz database",
    (value) => {
      expect(normalizeMacTimeZone(value)).not.toBeNull();
    },
  );

  test("keeps the host and UTC aliases", () => {
    expect(normalizeMacTimeZone("none")).toBe(HOST_TIME_ZONE);
    expect(normalizeMacTimeZone("Z")).toBe("UTC");
    expect(normalizeMacTimeZone("zulu")).toBe("UTC");
  });

  test.each(["BST", "NST", "SystemV/EST5", "SystemV/AST4"])(
    "refuses %p, which is not in the tz database",
    (value) => {
      expect(normalizeMacTimeZone(value)).toBeNull();
    },
  );

  // Node's ICU resolves these legacy IDs to unrelated zones; Bun's refuses them.
  test.each([
    ["BST", "Asia/Dhaka"],
    ["NST", "Pacific/Auckland"],
    ["SystemV/EST5", "SystemV/EST5"],
  ])("refuses %p even when ICU resolves it to %p", (value, resolved) => {
    expect(normalizeMacTimeZone(value, { resolve: () => resolved })).toBeNull();
  });

  test("returns the name ICU resolves it to", () => {
    expect(normalizeMacTimeZone("Asia/Kolkata", { resolve: () => "Asia/Calcutta" })).toBe(
      "Asia/Calcutta",
    );
  });

  describe("with a private zoneinfo folder", () => {
    const dir = mkdtempSync(join(tmpdir(), "zoneinfo-"));
    mkdirSync(join(dir, "Europe"));
    writeFileSync(join(dir, "Europe", "Berlin"), "");
    writeFileSync(join(dir, "secret"), "");
    const zoneinfoDirs = [join(dir, "missing"), dir];
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    test("matches names case-insensitively", () => {
      expect(normalizeMacTimeZone("europe/BERLIN", { zoneinfoDirs })).toBe("Europe/Berlin");
    });

    test.each(["Europe", "Europe/../secret", "Europe/Paris"])("refuses %p", (value) => {
      expect(normalizeMacTimeZone(value, { resolve: (v) => v, zoneinfoDirs })).toBeNull();
    });
  });
});

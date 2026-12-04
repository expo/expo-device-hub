import { e2eDevice, requireE2E } from "./e2e-preconditions";
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "child_process";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { capabilityConfigPath } from "../capabilities";
import { HOST_TIME_ZONE_KEY, SPRINGBOARD_STALE_KEY } from "../time-zone";
import { timeZoneFile } from "../time-zone-capability";
import { UI_OPTIONS, UI_STATUS_METADATA_KEYS } from "../ui-settings";

// Drives the built CLI's `ui` verb against whatever simulator is already
// booted (the CI `sim-test.yml` job boots one before running this directory).
// Each assertion reads the underlying preference store the simulator actually
// consults — com.apple.Accessibility, com.apple.mediaaccessibility,
// com.apple.UIKit — or `simctl ui` for the options it natively reports,
// rather than trusting the value the CLI itself echoes back.

const PKG_DIR = join(import.meta.dir, "../..");
const CLI = join(PKG_DIR, "dist/serve-sim.js");

const udid = e2eDevice();

// `simctl ui` hangs *intermittently per-call* on GitHub's shared macOS
// runners — a probe can succeed and the very next call hang for minutes
// (the same unwarmed-UI-plane breakage the avcc and ax suites skip around),
// so no point-in-time health check can gate this reliably. Skip on CI by
// default; SERVE_SIM_UI_E2E=1 forces the suite on for runners where the
// simulator UI plane actually works. Off-CI, a bounded probe still guards
// against a wedged local sim.
const skipOnCi = !!process.env.CI && process.env.SERVE_SIM_UI_E2E !== "1";

function simctlUiUsable(): boolean {
  if (!udid) return false;
  if (skipOnCi) {
    console.warn(
      "[ui-settings.e2e] skipping on CI: `simctl ui` hangs intermittently on shared runners (set SERVE_SIM_UI_E2E=1 to force)",
    );
    return false;
  }
  try {
    execFileSync("xcrun", ["simctl", "ui", udid, "appearance"], {
      encoding: "utf-8",
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return true;
  } catch {
    console.warn("[ui-settings.e2e] skipping: `simctl ui` is not functional on this host");
    return false;
  }
}

// The `simctl ui` probe is an intentional exclusion, not a precondition: it
// skips on CI by design (see above), so it must not fail the required run.
const ready = Boolean(udid && existsSync(CLI));
requireE2E("ui-settings.e2e", ready);
const describeIfSim = ready && simctlUiUsable() ? describe : describe.skip;

// Timeouts on every child call so a wedged simulator fails the test instead
// of hanging the CI job.
const EXEC_TIMEOUT_MS = 15_000;

function cli(...args: string[]): string {
  return execFileSync("node", [CLI, "ui", ...args, "-d", udid!], {
    encoding: "utf-8",
    timeout: EXEC_TIMEOUT_MS,
  }).trim();
}

function simDefault(domain: string, key: string): string {
  try {
    return execFileSync("xcrun", ["simctl", "spawn", udid!, "defaults", "read", domain, key], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: EXEC_TIMEOUT_MS,
    }).trim();
  } catch {
    return "<missing>";
  }
}

function simctlUi(subcommand: string): string {
  return execFileSync("xcrun", ["simctl", "ui", udid!, subcommand], {
    encoding: "utf-8",
    timeout: EXEC_TIMEOUT_MS,
  }).trim();
}

/**
 * launchd environment variable inside the simulator, or null when unset.
 * `launchctl unsetenv` leaves `getenv` reporting either an error or an empty
 * string depending on the runtime; both mean "no override".
 */
function simEnv(name: string): string | null {
  try {
    return (
      execFileSync("xcrun", ["simctl", "getenv", udid!, name], {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: EXEC_TIMEOUT_MS,
      }).trim() || null
    );
  } catch {
    return null;
  }
}

describeIfSim("serve-sim ui (simulator-wide options)", () => {
  afterAll(() => {
    // Leave the simulator in stock state for whatever runs next.
    for (const [option, value] of [
      ["appearance", "light"],
      ["liquid-glass", "clear"],
      ["color-filter", "none"],
      ["text-size", "large"],
      ["reduce-motion", "off"],
      ["increase-contrast", "off"],
      ["show-borders", "off"],
      ["reduce-transparency", "off"],
      ["voiceover", "off"],
      ["time-zone", "host"],
    ] as const) {
      try {
        cli(option, value);
      } catch {}
    }
    // Ten CLI children at about a second each run past bun's 5s default.
  }, 30_000);

  test("appearance switches dark and back", () => {
    cli("appearance", "dark");
    expect(simctlUi("appearance")).toBe("dark");
    cli("appearance", "light");
    expect(simctlUi("appearance")).toBe("light");
  });

  test("liquid glass writes the UIKit legibility preference", () => {
    cli("liquid-glass", "tinted");
    expect(simDefault("com.apple.UIKit", "UIViewGlassLegibilitySetting")).toBe("1");
    expect(cli("liquid-glass")).toBe("tinted");
    cli("liquid-glass", "clear");
    expect(simDefault("com.apple.UIKit", "UIViewGlassLegibilitySetting")).toBe("0");
    // Five simctl children at ~1s each sits on bun's 5s default.
  }, 15_000);

  test("color filters set the media-accessibility display filter", () => {
    const cases = [
      ["grayscale", "1"],
      ["red-green", "2"],
      ["green-red", "4"],
      ["blue-yellow", "8"],
    ] as const;
    for (const [name, type] of cases) {
      cli("color-filter", name);
      expect(
        simDefault("com.apple.mediaaccessibility", "__Color__.MADisplayFilterCategoryEnabled"),
      ).toBe("1");
      expect(simDefault("com.apple.mediaaccessibility", "__Color__.MADisplayFilterType")).toBe(
        type,
      );
      expect(cli("color-filter")).toBe(name);
    }
    // Grayscale additionally mirrors into the Accessibility domain.
    cli("color-filter", "grayscale");
    expect(simDefault("com.apple.Accessibility", "GrayscaleDisplay")).toBe("1");
    cli("color-filter", "none");
    expect(
      simDefault("com.apple.mediaaccessibility", "__Color__.MADisplayFilterCategoryEnabled"),
    ).toBe("0");
    expect(simDefault("com.apple.Accessibility", "GrayscaleDisplay")).toBe("0");
  }, 30_000);

  test("text size sets the content size category", () => {
    cli("text-size", "accessibility-medium");
    expect(simctlUi("content_size")).toBe("accessibility-medium");
    cli("text-size", "large");
    expect(simctlUi("content_size")).toBe("large");
  });

  test("increase contrast toggles through simctl ui", () => {
    cli("increase-contrast", "on");
    expect(simctlUi("increase_contrast")).toBe("enabled");
    cli("increase-contrast", "off");
    expect(simctlUi("increase_contrast")).toBe("disabled");
  });

  test.each([
    ["reduce-motion", "ReduceMotionEnabled"],
    ["show-borders", "ButtonShapesEnabled"],
    ["reduce-transparency", "EnhancedBackgroundContrastEnabled"],
    ["voiceover", "VoiceOverTouchEnabled"],
  ] as const)(
    "%s writes %s in com.apple.Accessibility",
    (option, key) => {
      cli(option, "on");
      expect(simDefault("com.apple.Accessibility", key)).toBe("1");
      expect(cli(option)).toBe("on");
      cli(option, "off");
      expect(simDefault("com.apple.Accessibility", key)).toBe("0");
      expect(cli(option)).toBe("off");
    },
    15_000,
  );

  test("status reports every option and the read-only metadata as json", () => {
    // bun test runs this file in UTC; node children get the Mac's zone unless TZ is set.
    const env = { ...process.env };
    delete env.TZ;
    const run = (...args: string[]) =>
      execFileSync("node", args, { encoding: "utf-8", env, timeout: EXEC_TIMEOUT_MS }).trim();
    const status = JSON.parse(run(CLI, "ui", "status", "--json", "-d", udid!)) as Record<
      string,
      string
    >;
    expect(Object.keys(status).sort()).toEqual(
      [...Object.keys(UI_OPTIONS), ...UI_STATUS_METADATA_KEYS].sort(),
    );
    expect(status[SPRINGBOARD_STALE_KEY]).toMatch(/^(yes|no)$/);
    expect(status[HOST_TIME_ZONE_KEY]).toBe(
      run("-p", "Intl.DateTimeFormat().resolvedOptions().timeZone"),
    );
  });

  // Only the clock capability's dylib can shift an app's clock, and no session owns this device.
  test("clock refuses a time without a session and stays on the host time", () => {
    const refused = spawnSync("node", [CLI, "ui", "clock", "2030-01-01T09:00", "-d", udid!], {
      encoding: "utf-8",
      timeout: EXEC_TIMEOUT_MS,
    });
    expect(refused.status).toBe(1);
    // The message alone, not a stack trace into the bundle.
    expect(refused.stderr.trim()).toMatch(/^Setting the clock of \S+ needs a serve-sim session/);
    expect(refused.stderr.trim().split("\n")).toHaveLength(1);
    expect(cli("clock")).toBe("host");
    expect(() => cli("clock", "tomorrow")).toThrow(/2030-01-01T09:00/);
  });

  // `simctl getenv` reads the launchd_sim store new processes inherit from.
  // No server streams this device, so the CLI leaves the capability off: apps get the zone from
  // launchd at launch. `simctl getenv` reads the launchd_sim store new processes inherit from.
  test("time zone sets TZ and the zone file, and clears them for host", () => {
    const zoneFile = () => readFileSync(timeZoneFile(udid!), "utf-8").trim();
    cli("time-zone", "Asia/Tokyo");
    expect(simEnv("TZ")).toBe("Asia/Tokyo");
    expect(cli("time-zone")).toBe("Asia/Tokyo");
    expect(zoneFile()).toBe("Asia/Tokyo");
    const config = capabilityConfigPath(udid!);
    expect(existsSync(config) ? readFileSync(config, "utf-8") : "").not.toContain(
      "libServeSimTimeZone",
    );
    cli("time-zone", "europe/berlin");
    expect(simEnv("TZ")).toBe("Europe/Berlin");
    cli("time-zone", "host");
    expect(simEnv("TZ")).toBeNull();
    expect(cli("time-zone")).toBe("host");
    expect(zoneFile()).toBe("host");
  }, 30_000);
});

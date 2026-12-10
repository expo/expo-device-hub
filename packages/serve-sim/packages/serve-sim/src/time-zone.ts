// Intl only, so the browser bundle can import it.

export const HOST_TIME_ZONE = "host";

/** Read-only status metadata: "yes" while the status bar clock shows a zone set earlier. */
export const SPRINGBOARD_STALE_KEY = "springboard-time-zone-stale";

/** Read-only status metadata: the Mac's IANA zone, which `host` resolves to. */
export const HOST_TIME_ZONE_KEY = "host-time-zone";

/**
 * How long a zone write waits for another one on the same simulator. It is not sized to outlast
 * the other one, which can hold the lock for minutes while it waits for the device lock: while
 * that one still runs, a queued change fails fast and says to try again when it finishes, so a
 * sidebar pick or a host action is not held for minutes.
 */
export const TIME_ZONE_LOCK_WAIT_MS = 30_000;

export const SPRINGBOARD_RESTART_COMMAND_TIMEOUT_MS = 30_000;
export const SPRINGBOARD_RESTART_TIMEOUT_MS =
  TIME_ZONE_LOCK_WAIT_MS + SPRINGBOARD_RESTART_COMMAND_TIMEOUT_MS + 5_000;

/**
 * How long the resident egress boot checks of one capability publish can take, its rollback
 * included: on a Simulator with resident egress, up to 5 checks, each an egress helper run of up
 * to 15 s.
 */
export const RESIDENT_BOOT_CHECKS_MS = 5 * 15_000;

/**
 * How long a caller waits for a zone write: this lock wait, then the write's own longest hold,
 * its rollback included (the device lock, 90 s, 14 simctl spawns of up to 30 s each, 15 s to
 * check the boot identity if a clock record is present, and 75 s for the resident egress boot
 * checks), then 30 s for the CLI to start. 30 + 90 + 14 × 30 + 15 + 75 + 30 = 660 s. A shorter
 * deadline could kill `serve-sim ui time-zone` after launchd's TZ changed and before the rollback.
 */
export const TIME_ZONE_WRITE_TIMEOUT_MS =
  TIME_ZONE_LOCK_WAIT_MS + 90_000 + 14 * 30_000 + 15_000 + RESIDENT_BOOT_CHECKS_MS + 30_000;

const HOST_ALIASES = new Set(["host", "system", "default", "auto", "none", "reset"]);

/** Whether a value asks for the Mac's setting back. */
export function isHostAlias(value: string): boolean {
  return HOST_ALIASES.has(value.trim().toLowerCase());
}
// ICU resolves each of these to itself, not to UTC, so they are folded here instead.
const UTC_ALIASES = new Set(["utc", "gmt", "z", "zulu", "etc/utc", "etc/gmt"]);

/** Always starts with UTC, which V8 leaves out of its list. */
export function supportedTimeZones(): readonly string[] {
  let zones: readonly string[] = [];
  try {
    zones = Intl.supportedValuesOf("timeZone");
  } catch {}
  return ["UTC", ...zones.filter((zone) => zone !== "UTC")];
}

/** `GMT+9` / `GMT-3:30` at `at`, or "" for a zone ICU does not know. */
export function timeZoneOffsetLabel(zone: string, at = new Date()): string {
  try {
    return (
      new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "shortOffset" })
        .formatToParts(at)
        .find((part) => part.type === "timeZoneName")?.value ?? ""
    );
  } catch {
    return "";
  }
}

/** Bare offsets are refused: ICU accepts them, `TZ` does not. */
export function normalizeTimeZone(value: string): string | null {
  const trimmed = value.trim();
  const lower = trimmed.toLowerCase();
  if (!lower) return null;
  if (isHostAlias(lower)) return HOST_TIME_ZONE;
  if (UTC_ALIASES.has(lower)) return "UTC";
  try {
    const resolved = new Intl.DateTimeFormat("en-US", { timeZone: trimmed }).resolvedOptions()
      .timeZone;
    return /^[+-]/.test(resolved) ? null : resolved;
  } catch {
    return null;
  }
}

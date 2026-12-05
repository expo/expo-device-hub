// Intl only, so the browser bundle can import it.

export const HOST_TIME_ZONE = "host";

/**
 * How long a zone write waits for another one on the same simulator. It is not sized to outlast
 * the other one: while that one still runs, a queued change fails fast and says to try again when
 * it finishes, so a sidebar pick or a host action is not held for minutes.
 */
export const TIME_ZONE_LOCK_WAIT_MS = 30_000;

/**
 * How long a caller waits for a zone write: this lock wait (30 s), then the write's own longest
 * hold, its rollback included (4 simctl spawns of up to 30 s each), then 30 s for the CLI to start.
 * A shorter deadline could kill `serve-sim ui time-zone` after launchd's TZ changed and before the
 * rollback.
 */
export const TIME_ZONE_WRITE_TIMEOUT_MS = 30_000 + 4 * 30_000 + 30_000;

const HOST_ALIASES = new Set(["host", "system", "default", "auto", "none", "reset"]);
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
  if (HOST_ALIASES.has(lower)) return HOST_TIME_ZONE;
  if (UTC_ALIASES.has(lower)) return "UTC";
  try {
    const resolved = new Intl.DateTimeFormat("en-US", { timeZone: trimmed }).resolvedOptions()
      .timeZone;
    return /^[+-]/.test(resolved) ? null : resolved;
  } catch {
    return null;
  }
}

/**
 * Parses Apple unified-log / `.ips` timestamps (e.g. `2026-12-10 14:30:22.482217-0800`,
 * `2026-12-10 14:30:23.3198 -0800`) and ISO strings to Unix microseconds, preserving
 * sub-millisecond precision without floating-point loss.
 */
export function parseLogTimestampUs(timestamp: unknown): number | null {
  if (typeof timestamp !== "string" || !timestamp) return null;
  const trimmed = timestamp.trim();
  const fracMatch = /(?:T|\s)\d{2}:\d{2}:\d{2}\.(\d+)/.exec(trimmed);
  const subMsUs = fracMatch ? Number(fracMatch[1]!.padEnd(6, "0").slice(3, 6)) : 0;
  const normalized = trimmed
    .replace(/^(\d{4}-\d{2}-\d{2})\s+/, "$1T")
    .replace(/(\.\d{3})\d+/, "$1")
    .replace(/\s*([+-]\d{2}):?(\d{2})$/, "$1:$2");
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : ms * 1_000 + subMsUs;
}

/** Parses Apple unified-log timestamps and ISO strings to Unix milliseconds. */
export function parseLogTimestamp(timestamp: unknown): number | null {
  const us = parseLogTimestampUs(timestamp);
  return us === null ? null : Math.floor(us / 1_000);
}

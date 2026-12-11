/** Parses Apple unified-log timestamps (e.g. `2026-12-10 14:30:22.482217-0800`) and ISO strings. */
export function parseLogTimestamp(timestamp: unknown): number | null {
  if (typeof timestamp !== "string" || !timestamp) return null;
  const normalized = timestamp
    .trim()
    .replace(" ", "T")
    .replace(/(\.\d{3})\d+/, "$1")
    .replace(/\s*([+-]\d{2}):?(\d{2})$/, "$1:$2");
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : ms;
}

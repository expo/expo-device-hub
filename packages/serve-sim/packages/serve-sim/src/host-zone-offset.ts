import { execFile } from "child_process";
import { existsSync } from "fs";
import { intlZoneOffset } from "./clock";

// The simulator reads the Mac's tz database, and serve-sim's Node can carry an older one: Node 22
// still had British Columbia on daylight saving time after the Mac had it on UTC-7 all year, so
// 09:00 there became 10:00 on the simulator. `date` converts with the Mac's rules. Its `%z` gives
// a zone's current offset even for a past instant, so the offset comes from the wall time.
const ZONEINFO = ["/var/db/timezone/zoneinfo", "/usr/share/zoneinfo"];
const ZONE_NAME = /^[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)*$/;
const DATE_TIMEOUT_MS = 5_000;

/** Whether the Mac has `zone`; `date` reads an unknown one as UTC without an error. */
function macHasZone(zone: string): boolean {
  return ZONE_NAME.test(zone) && ZONEINFO.some((dir) => existsSync(`${dir}/${zone}`));
}

/**
 * How far `zone`'s wall clock is ahead of UTC at `at` on the Mac, in milliseconds. It uses this
 * runtime's database when the Mac does not have the zone or `date` fails.
 */
export async function hostZoneOffset(zone: string, at: number): Promise<number> {
  if (!macHasZone(zone)) return intlZoneOffset(zone, at);
  const seconds = Math.floor(at / 1000);
  const out = await new Promise<string | null>((resolve) => {
    execFile(
      "/bin/date",
      ["-r", String(seconds), "+%Y-%m-%dT%H:%M:%S"],
      { env: { TZ: zone }, encoding: "utf-8", timeout: DATE_TIMEOUT_MS },
      (err, stdout) => resolve(err ? null : String(stdout).trim()),
    );
  });
  const match =
    out === null ? null : /^(\d{4,})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/.exec(out);
  if (!match) return intlZoneOffset(zone, at);
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  return Date.UTC(year!, month! - 1, day, hour, minute, second) - seconds * 1000;
}

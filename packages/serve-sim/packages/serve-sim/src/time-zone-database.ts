// Server only: it reads the Mac's tz database.
// The browser bundle imports ./time-zone, which stays free of fs.
import { readdirSync, statSync } from "fs";
import { join } from "path";
import { HOST_TIME_ZONE, normalizeTimeZone } from "./time-zone";

const ZONEINFO_DIRS = ["/var/db/timezone/zoneinfo", "/usr/share/zoneinfo"];
// Letters first in each part, and no dots, so a name cannot leave the zoneinfo folder.
const ZONE_NAME = /^[A-Za-z][\w+-]*(?:\/[A-Za-z][\w+-]*)*$/;

/** Whether `name` is a zone file under `dir`, matched case-insensitively. */
function hasZoneFile(dir: string, name: string): boolean {
  let path = dir;
  for (const part of name.toLowerCase().split("/")) {
    let entries: string[];
    try {
      entries = readdirSync(path);
    } catch {
      return false;
    }
    const entry = entries.find((candidate) => candidate.toLowerCase() === part);
    if (!entry) return false;
    path = join(path, entry);
  }
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function inDatabase(name: string, dirs: readonly string[]): boolean {
  return ZONE_NAME.test(name) && dirs.some((dir) => hasZoneFile(dir, name));
}

interface MacTimeZoneOptions {
  resolve?: (value: string) => string | null;
  zoneinfoDirs?: readonly string[];
}

/**
 * normalizeTimeZone, then refuse a name the Mac's tz database does not have.
 * ICU also takes legacy IDs that TZ cannot use: Node resolves BST to Asia/Dhaka,
 * and SystemV/EST5 resolves to itself. The host and UTC aliases are always taken.
 */
export function normalizeMacTimeZone(
  value: string,
  { resolve = normalizeTimeZone, zoneinfoDirs = ZONEINFO_DIRS }: MacTimeZoneOptions = {},
): string | null {
  const zone = resolve(value);
  if (zone === null || zone === HOST_TIME_ZONE || zone === "UTC") return zone;
  return inDatabase(value.trim(), zoneinfoDirs) && inDatabase(zone, zoneinfoDirs) ? zone : null;
}

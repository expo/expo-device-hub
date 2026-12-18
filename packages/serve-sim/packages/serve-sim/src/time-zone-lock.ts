import { withSimulatorSettingLock } from "./simulator-setting-lock";
import { TIME_ZONE_LOCK_WAIT_MS } from "./time-zone";

/** Every writer of launchd's TZ shares this lock, regardless of its serve-sim state directory. */
export function withTimeZoneLock<T>(
  udid: string,
  fn: () => Promise<T>,
  waitMs = TIME_ZONE_LOCK_WAIT_MS,
): Promise<T> {
  return withSimulatorSettingLock("time zone", udid, waitMs, fn);
}

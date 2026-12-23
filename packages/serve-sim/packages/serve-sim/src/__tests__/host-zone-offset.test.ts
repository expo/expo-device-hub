import { describe, expect, test } from "bun:test";
import { hostZoneOffset } from "../host-zone-offset";

const HOUR = 3_600_000;

describe("hostZoneOffset", () => {
  test("reads the Mac's offset, with daylight saving time", async () => {
    expect(await hostZoneOffset("Asia/Tokyo", Date.UTC(2030, 0, 1))).toBe(9 * HOUR);
    expect(await hostZoneOffset("America/New_York", Date.UTC(2030, 0, 1))).toBe(-5 * HOUR);
    expect(await hostZoneOffset("America/New_York", Date.UTC(2030, 6, 1))).toBe(-4 * HOUR);
    expect(await hostZoneOffset("Asia/Kathmandu", Date.UTC(2030, 0, 1))).toBe(5.75 * HOUR);
    expect(await hostZoneOffset("UTC", Date.UTC(2030, 0, 1))).toBe(0);
  });

  // `date +%z` gives a zone's current offset even for a past instant, so the offset comes from
  // the wall time instead.
  test("reads the offset a zone had at a past instant", async () => {
    // 09:00 PST, before British Columbia moved to UTC-7 all year.
    expect(await hostZoneOffset("America/Vancouver", Date.UTC(2025, 0, 15, 17))).toBe(-8 * HOUR);
    // Moscow was at UTC+4 from 2011 to 2014.
    expect(await hostZoneOffset("Europe/Moscow", Date.UTC(2013, 6, 4))).toBe(4 * HOUR);
    expect(await hostZoneOffset("America/New_York", Date.UTC(2013, 0, 4))).toBe(-5 * HOUR);
    expect(await hostZoneOffset("America/New_York", Date.UTC(2013, 6, 4))).toBe(-4 * HOUR);
  });

  test("keeps an offset that is not whole minutes", async () => {
    // Liberia was at UTC-0:44:30 until 1972.
    expect(await hostZoneOffset("Africa/Monrovia", 0)).toBe(-(44 * 60 + 30) * 1000);
  });

  test("does not read a zone the Mac lacks as UTC", async () => {
    await expect(hostZoneOffset("Not/AZone", Date.UTC(2030, 0, 1))).rejects.toThrow(RangeError);
    await expect(hostZoneOffset("../etc/passwd", Date.UTC(2030, 0, 1))).rejects.toThrow();
  });
});

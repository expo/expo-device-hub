import { describe, expect, test } from "bun:test";
import { HOST_CLOCK, clockTarget, clockValue, normalizeClock, zoneWallTime } from "../clock";

describe("normalizeClock", () => {
  test("folds the host aliases", () => {
    for (const value of ["host", "Reset", " default "])
      expect(normalizeClock(value)).toBe(HOST_CLOCK);
  });

  test("keeps a date and time without a zone, to read in the simulator's zone", () => {
    expect(normalizeClock("2030-01-01T09:00")).toBe("2030-01-01T09:00:00");
    expect(normalizeClock("2030-01-01 09:00:30")).toBe("2030-01-01T09:00:30");
  });

  test("drops a fraction of a second, with or without a zone", () => {
    expect(normalizeClock("2030-01-01T09:00:00.500")).toBe("2030-01-01T09:00:00");
    expect(normalizeClock("2030-01-01 09:00:30.123456789")).toBe("2030-01-01T09:00:30");
    expect(normalizeClock("2030-01-01T09:00:00.500Z")).toBe("2030-01-01T09:00:00Z");
    expect(normalizeClock("2030-01-01T09:00.500")).toBeNull();
    expect(normalizeClock("2030-01-01T09:00:00.")).toBeNull();
  });

  test("turns a date and time with a zone into UTC", () => {
    expect(normalizeClock("2030-01-01T09:00Z")).toBe("2030-01-01T09:00:00Z");
    expect(normalizeClock("2030-01-01T09:00:00+09:00")).toBe("2030-01-01T00:00:00Z");
    expect(normalizeClock("2030-01-01T09:00:00.250-0130")).toBe("2030-01-01T10:30:00Z");
  });

  test("refuses anything that is not one date and time", () => {
    for (const value of [
      "",
      "--help",
      "tomorrow",
      "2030-01-01",
      "2030-02-30T09:00",
      "2030-01-01T24:00",
      "2030-01-01T09:60",
      "2030-01-01T09:00+25:00",
      "12030-01-01T09:00",
    ]) {
      expect(normalizeClock(value)).toBeNull();
    }
  });
});

describe("clockTarget", () => {
  test("reads a value without a zone in the given zone", async () => {
    expect(await clockTarget("2030-01-01T09:00:00", "Asia/Tokyo")).toBe(
      Date.UTC(2030, 0, 1, 0, 0, 0),
    );
    // Daylight saving time: New York is UTC-4 in July.
    expect(await clockTarget("2030-07-01T12:00:00", "America/New_York")).toBe(
      Date.UTC(2030, 6, 1, 16, 0, 0),
    );
    expect(await clockTarget("2030-01-01T12:00:00", "America/New_York")).toBe(
      Date.UTC(2030, 0, 1, 17, 0, 0),
    );
  });

  test("is null for a wall time that daylight saving time skips", async () => {
    expect(await clockTarget("2030-03-10T02:30:00", "America/New_York")).toBeNull();
    expect(await clockTarget("2030-03-31T02:30:00", "Europe/Berlin")).toBeNull();
  });

  test("takes the first of a wall time that repeats when daylight saving time ends", async () => {
    // 01:30 happens twice in New York on 2030-11-03: first at UTC-4.
    expect(await clockTarget("2030-11-03T01:30:00", "America/New_York")).toBe(
      Date.UTC(2030, 10, 3, 5, 30),
    );
    // East of UTC too: Berlin repeats 02:30 on 2030-10-27, first at UTC+2.
    expect(await clockTarget("2030-10-27T02:30:00", "Europe/Berlin")).toBe(
      Date.UTC(2030, 9, 27, 0, 30),
    );
    // Sydney repeats 02:30 on 2030-04-07, first at UTC+11.
    expect(await clockTarget("2030-04-07T02:30:00", "Australia/Sydney")).toBe(
      Date.UTC(2030, 3, 6, 15, 30),
    );
  });

  test("handles half-hour transitions and a skipped calendar day", async () => {
    // Lord Howe changes by 30 minutes, rather than one hour.
    expect(await clockTarget("2030-10-06T02:15:00", "Australia/Lord_Howe")).toBeNull();
    expect(await clockTarget("2030-04-07T01:45:00", "Australia/Lord_Howe")).toBe(
      Date.UTC(2030, 3, 6, 14, 45),
    );
    // Samoa moved across the date line, skipping all of December 30.
    expect(await clockTarget("2011-12-30T12:00:00", "Pacific/Apia")).toBeNull();
    expect(await clockTarget("2011-12-31T12:00:00", "Pacific/Apia")).toBe(
      Date.UTC(2011, 11, 30, 22),
    );
  });

  test("keeps quarter-hour and historical second offsets when reading local time", async () => {
    expect(await clockTarget("2030-01-01T09:00:00", "Asia/Kathmandu")).toBe(
      Date.UTC(2030, 0, 1, 3, 15),
    );
    expect(await clockTarget("2030-01-01T09:00:00", "Pacific/Chatham")).toBe(
      Date.UTC(2029, 11, 31, 19, 15),
    );
    expect(await clockTarget("1971-01-01T00:00:00", "Africa/Monrovia")).toBe(
      Date.UTC(1971, 0, 1, 0, 44, 30),
    );
  });

  test("converts with the zone offsets it is given", async () => {
    // The Mac can know a newer rule than this runtime: Vancouver at UTC-7 all year.
    const vancouver = () => -7 * 3_600_000;
    expect(await clockTarget("2030-01-01T09:00:00", "America/Vancouver", vancouver)).toBe(
      Date.UTC(2030, 0, 1, 16),
    );
    expect(await clockValue(1_000, Date.UTC(2030, 0, 1, 16), "America/Vancouver", vancouver)).toBe(
      "2030-01-01T09:00:01-07:00",
    );
  });

  test("ignores the zone for a UTC value", async () => {
    expect(await clockTarget("2030-01-01T00:00:00Z", "Asia/Tokyo")).toBe(Date.UTC(2030, 0, 1));
  });
});

describe("clockValue", () => {
  test("reports host for no offset, else the shifted time now in the zone, with its offset", async () => {
    const now = Date.UTC(2026, 10, 3, 5, 0, 0, 400);
    expect(await clockValue(0, now, "Asia/Tokyo")).toBe(HOST_CLOCK);
    expect(await clockValue(86_400_000, now, "Asia/Tokyo")).toBe("2026-11-04T14:00:00+09:00");
    expect(await clockValue(-3_600_000, now, "America/St_Johns")).toBe("2026-11-03T00:30:00-03:30");
    // UTC itself says so; a zone that is at +00:00 now keeps its offset.
    expect(await clockValue(1_000, now, "UTC")).toBe("2026-11-03T05:00:01Z");
    expect(await clockValue(1_000, Date.UTC(2026, 0, 1), "Europe/London")).toBe(
      "2026-01-01T00:00:01+00:00",
    );
  });

  test("reports UTC when the zone's offset has seconds", async () => {
    // Monrovia was 44 minutes 30 seconds behind UTC until 1972.
    expect(await clockValue(1_000, Date.UTC(1971, 0, 1), "Africa/Monrovia")).toBe(
      "1971-01-01T00:00:01Z",
    );
  });

  test("reports a value that sets the same time again", async () => {
    const now = Date.UTC(2026, 10, 3, 5, 0, 0);
    const value = await clockValue(86_400_000, now, "Asia/Kolkata");
    expect(Date.parse(normalizeClock(value)!)).toBe(now + 86_400_000);
  });

  test("round trips across epoch, leap day, DST boundaries, and unusual offsets", async () => {
    const dates = [
      Date.UTC(1970, 0, 1),
      Date.UTC(1971, 0, 1),
      Date.UTC(2000, 1, 29, 23, 59, 59),
      Date.UTC(2030, 2, 10, 6, 59, 59),
      Date.UTC(2030, 2, 10, 7),
      Date.UTC(2030, 10, 3, 5, 30),
      Date.UTC(2030, 10, 3, 6, 30),
    ];
    for (const zone of [
      "UTC",
      "America/New_York",
      "Africa/Monrovia",
      "Asia/Kathmandu",
      "Pacific/Chatham",
      "Pacific/Kiritimati",
      "Australia/Lord_Howe",
    ]) {
      for (const at of dates) {
        const reported = await clockValue(1000, at - 1000, zone);
        expect(await clockTarget(normalizeClock(reported)!, zone)).toBe(at);
      }
    }
  });
});

describe("zoneWallTime", () => {
  test("is the zone's wall time at an instant", () => {
    const at = Date.UTC(2026, 10, 3, 5, 0, 30, 900);
    expect(zoneWallTime("Asia/Tokyo", at)).toBe("2026-11-03T14:00:30");
    expect(zoneWallTime("America/New_York", at)).toBe("2026-11-03T00:00:30");
  });
});

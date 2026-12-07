import { describe, expect, test } from "bun:test";
import {
  availableStreamModesForSerial,
  defaultStreamModeForSerial,
  isEmulatorSerial,
  parseEmulatorSerial,
} from "../src/device-capabilities.ts";

describe("device capabilities", () => {
  test("recognizes adb emulator serials and exposes their console port", () => {
    expect(parseEmulatorSerial("emulator-5554")).toEqual({
      consolePort: "5554",
    });
    expect(isEmulatorSerial("emulator-5554")).toBe(true);
    expect(parseEmulatorSerial("physical-device")).toBeNull();
    expect(isEmulatorSerial("emulator-5554-extra")).toBe(false);
  });

  test("offers host screenshot streaming only to emulators", () => {
    expect(availableStreamModesForSerial("emulator-5554")).toEqual(["scrcpy", "grpc-screenshot"]);
    expect(availableStreamModesForSerial("physical-device")).toEqual(["scrcpy"]);
  });

  test("only the configured serial can use AIM video", () => {
    const aimSerial = "127.0.0.1:5601";
    expect(availableStreamModesForSerial(aimSerial, aimSerial)).toEqual(["scrcpy", "aim"]);
    expect(defaultStreamModeForSerial(aimSerial, "aim", aimSerial)).toBe("aim");
    expect(defaultStreamModeForSerial(aimSerial, "scrcpy", aimSerial)).toBe("scrcpy");
    expect(defaultStreamModeForSerial("example-device", "aim", aimSerial)).toBe("scrcpy");
    expect(availableStreamModesForSerial("emulator-5554", aimSerial)).toEqual([
      "scrcpy",
      "grpc-screenshot",
    ]);
  });
});

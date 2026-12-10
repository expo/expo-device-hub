import { describe, expect, it } from "bun:test";
import { UnknownKeyError, keyPressToKeyEvents } from "../text-to-keys";

describe("keyPressToKeyEvents", () => {
  it("maps named special keys and aliases to USB HID usage codes", () => {
    expect(keyPressToKeyEvents("enter")).toEqual([
      { type: "down", usage: 0x28 },
      { type: "up", usage: 0x28 },
    ]);
    expect(keyPressToKeyEvents("Return")).toEqual(keyPressToKeyEvents("enter"));
    expect(keyPressToKeyEvents("backspace")).toEqual([
      { type: "down", usage: 0x2a },
      { type: "up", usage: 0x2a },
    ]);
    expect(keyPressToKeyEvents("arrow-up")).toEqual([
      { type: "down", usage: 0x52 },
      { type: "up", usage: 0x52 },
    ]);
    expect(keyPressToKeyEvents("escape")).toEqual([
      { type: "down", usage: 0x29 },
      { type: "up", usage: 0x29 },
    ]);
  });

  it("wraps modifier key downs before and ups in reverse order after the key", () => {
    expect(keyPressToKeyEvents("a", ["command", "shift", "cmd"])).toEqual([
      { type: "down", usage: 0xe3 },
      { type: "down", usage: 0xe1 },
      { type: "down", usage: 0x04 },
      { type: "up", usage: 0x04 },
      { type: "up", usage: 0xe1 },
      { type: "up", usage: 0xe3 },
    ]);
  });

  it("adds implicit shift for uppercase characters without duplicating explicit shift", () => {
    expect(keyPressToKeyEvents("A")).toEqual([
      { type: "down", usage: 0xe1 },
      { type: "down", usage: 0x04, key: "A", shifted: true },
      { type: "up", usage: 0x04 },
      { type: "up", usage: 0xe1 },
    ]);
    expect(keyPressToKeyEvents("A", ["shift"])).toEqual([
      { type: "down", usage: 0xe1 },
      { type: "down", usage: 0x04 },
      { type: "up", usage: 0x04 },
      { type: "up", usage: 0xe1 },
    ]);
  });

  it("throws UnknownKeyError for unsupported keys, modifiers, and Object.prototype names", () => {
    expect(() => keyPressToKeyEvents("super_bogus")).toThrow(UnknownKeyError);
    expect(() => keyPressToKeyEvents("a", ["hyper"])).toThrow(UnknownKeyError);
    for (const protoKey of ["constructor", "__proto__", "toString", "valueOf"]) {
      expect(() => keyPressToKeyEvents(protoKey)).toThrow(UnknownKeyError);
      expect(() => keyPressToKeyEvents("a", [protoKey])).toThrow(UnknownKeyError);
    }
  });
});

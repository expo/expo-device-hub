import { expect, test } from "bun:test";
import { streamPhase } from "../client/simulator/stream-phase";

test("before any frame the stream is connecting", () => {
  expect(streamPhase({ live: false, hadFrame: false, failed: false })).toBe("connecting");
});

test("frames flowing is live", () => {
  expect(streamPhase({ live: true, hadFrame: true, failed: false })).toBe("live");
});

test("losing frames after one was shown is reconnecting, not connecting", () => {
  expect(streamPhase({ live: false, hadFrame: true, failed: false })).toBe("reconnecting");
});

test("a failure wins over every other state", () => {
  expect(streamPhase({ live: false, hadFrame: true, failed: true })).toBe("failed");
  expect(streamPhase({ live: false, hadFrame: false, failed: true })).toBe("failed");
});

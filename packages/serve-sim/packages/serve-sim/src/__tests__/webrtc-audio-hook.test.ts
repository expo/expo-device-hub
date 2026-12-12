import { expect, test } from "bun:test";
import { runChildSuite } from "./fixtures/run-child-suite";

test("useWebRtcStream audio transceiver negotiation and lifecycle", async () => {
  const result = await runChildSuite("webrtc-audio-hook.child.tsx", { timeoutMs: 20_000 });
  expect(result.output).toContain("0 fail");
  expect(result.exitCode).toBe(0);
}, 25_000);

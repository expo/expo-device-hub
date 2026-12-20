import { expect, test } from "bun:test";
import { duoPanelStatus } from "../client/components/duo-panel-streams";

const live = { streaming: true, error: null, failure: null, retrying: false, playbackIssue: false };
const waiting = {
  streaming: false,
  error: null,
  failure: null,
  retrying: false,
  playbackIssue: false,
};

test("a healthy inactive feed does not hide a disconnected displayed panel", () => {
  expect(duoPanelStatus("avcc", 3, { 1: live, 3: waiting })).toEqual({
    streaming: false,
    error: null,
    playbackIssue: false,
    failureSession: null,
  });
  expect(duoPanelStatus("avcc", 1, { 1: live, 3: waiting })).toEqual({
    streaming: true,
    error: null,
    playbackIssue: false,
    failureSession: null,
  });
  expect(duoPanelStatus("mjpeg", 1, { 1: waiting, 3: live })).toEqual({
    streaming: false,
    error: null,
    playbackIssue: false,
    failureSession: null,
  });
});

/// The next codec, or the ladder restart, recovers a codec failure, so the panel reconnects.
test("a codec failure is not an error", () => {
  const failed = {
    ...waiting,
    failure: { kind: "codec" as const, codec: "vp9" as const, sessionId: "inner-session" },
  };
  expect(duoPanelStatus("webrtc", 3, { 1: live, 3: failed })).toEqual({
    streaming: false,
    error: null,
    playbackIssue: false,
    failureSession: "inner-session",
  });
  expect(duoPanelStatus("webrtc", 1, { 1: live, 3: failed }).failureSession).toBeNull();
});

test("the displayed panel's paused playback reaches the model, not the hidden panel's", () => {
  const paused = { ...live, playbackIssue: true };
  expect(duoPanelStatus("webrtc", 3, { 1: live, 3: paused }).playbackIssue).toBe(true);
  expect(duoPanelStatus("webrtc", 1, { 1: live, 3: paused }).playbackIssue).toBe(false);
});

test("a transport retry is not an error", () => {
  const retrying = { ...waiting, error: "WebRTC signaling failed. Retrying...", retrying: true };
  expect(duoPanelStatus("webrtc", 3, { 1: live, 3: retrying })).toEqual({
    streaming: false,
    error: null,
    playbackIssue: false,
    failureSession: null,
  });
});

test("native WebRTC errors reach the selected panel and clear after recovery or HTTP fallback", () => {
  const failed = { ...live, error: "WebRTC offer failed: HTTP 403." };
  expect(duoPanelStatus("webrtc", 3, { 1: live, 3: failed })).toEqual({
    streaming: false,
    error: failed.error,
    playbackIssue: false,
    failureSession: null,
  });
  expect(duoPanelStatus("webrtc", 3, { 1: live, 3: live })).toEqual({
    streaming: true,
    error: null,
    playbackIssue: false,
    failureSession: null,
  });
  expect(duoPanelStatus("mjpeg", 3, { 1: live, 3: failed })).toEqual({
    streaming: true,
    error: null,
    playbackIssue: false,
    failureSession: null,
  });
});

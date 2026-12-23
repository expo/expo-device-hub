import { expect, test } from "bun:test";
import { duoPanelStatus } from "../client/components/duo-panel-streams";

const live = { streaming: true, error: null, playbackIssue: false };
const waiting = { streaming: false, error: null, playbackIssue: false };

test("a healthy inactive feed does not hide a disconnected displayed panel", () => {
  expect(duoPanelStatus(3, { 1: live, 3: waiting })).toEqual({
    streaming: false,
    error: null,
    playbackIssue: false,
  });
  expect(duoPanelStatus(1, { 1: live, 3: waiting })).toEqual({
    streaming: true,
    error: null,
    playbackIssue: false,
  });
  expect(duoPanelStatus(1, { 1: waiting, 3: live })).toEqual({
    streaming: false,
    error: null,
    playbackIssue: false,
  });
});

test("the displayed panel's paused playback reaches the model, not the hidden panel's", () => {
  const paused = { ...live, playbackIssue: true };
  expect(duoPanelStatus(3, { 1: live, 3: paused }).playbackIssue).toBe(true);
  expect(duoPanelStatus(1, { 1: live, 3: paused }).playbackIssue).toBe(false);
});

test("the shown panel's error reaches the model, from WebRTC or HTTP, and clears after recovery", () => {
  const failed = { ...live, error: "WebRTC offer failed: HTTP 403." };
  expect(duoPanelStatus(3, { 1: live, 3: failed })).toEqual({
    streaming: false,
    error: failed.error,
    playbackIssue: false,
  });
  const stalled = { ...waiting, error: "Stream is not producing frames." };
  expect(duoPanelStatus(1, { 1: stalled, 3: live }).error).toBe(stalled.error);
  expect(duoPanelStatus(3, { 1: stalled, 3: live }).error).toBeNull();
  expect(duoPanelStatus(3, { 1: live, 3: live })).toEqual({
    streaming: true,
    error: null,
    playbackIssue: false,
  });
});

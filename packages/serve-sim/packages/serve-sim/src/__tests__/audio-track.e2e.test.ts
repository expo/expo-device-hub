import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { NativeCapture, type NativeUnsubscribe } from "../native";
import { DEFAULT_STREAM_ENCODER_SETTINGS } from "../stream-settings";
import {
  audioSections,
  buildAudioProbe,
  connectViewer,
  expectContinuousTone,
  expectMonoMix,
  expectSendingAnswer,
  expectSilentAnswer,
  toneChunk,
  type AudioProbe,
  type Signaling,
} from "./audio-e2e";
import { e2eDevice, requireE2E } from "./e2e-preconditions";
import { pollUntil } from "./helpers";

// LLP 0032 iOS audio track: the native publisher with a real simulator capture, fed from
// JS the way the server feeds the helper's PCM. Without the helper or the server, a failure
// here is in the addon.

const udid = e2eDevice();
requireE2E("audio-track.e2e", Boolean(udid));

describe.skipIf(!udid)("WebRTC audio track", () => {
  let capture: NativeCapture;
  let probe: AudioProbe;
  let unsubscribe: NativeUnsubscribe;
  const peerCounts: number[] = [];
  let pushes = 0;
  let accepted = 0;
  let feeder: ReturnType<typeof setInterval> | undefined;

  const signaling: Signaling = {
    offer: async (offer) => ((await capture.handleWebRTCOffer(offer)) as { sdp: string }).sdp,
    close: (sessionId) => capture.closeWebRTCSession(sessionId),
  };

  beforeAll(async () => {
    // Under the run's state folder, which e2e.sh removes after the run.
    const parent = process.env.SERVE_SIM_STATE_DIR ?? tmpdir();
    probe = buildAudioProbe(mkdtempSync(join(parent, "audio-track-")));
    capture = new NativeCapture(udid!, DEFAULT_STREAM_ENCODER_SETTINGS);
    await capture.start();
    unsubscribe = await capture.subscribeAudioPeers((count) => peerCounts.push(count));
    // Real-time 10 ms chunks, as the helper writes them.
    const started = performance.now();
    feeder = setInterval(() => {
      const due = Math.floor((performance.now() - started) / 10);
      for (; pushes < due; pushes += 1) {
        if (capture.pushAudio(toneChunk(pushes, true))) accepted += 1;
      }
    }, 10);
  }, 60_000);

  afterAll(async () => {
    clearInterval(feeder);
    await unsubscribe?.();
    await capture?.stop();
  }, 30_000);

  test("drops audio while no peer listens", async () => {
    expect(await pollUntil(() => pushes > 20, 5_000, 20)).toBe(true);
    expect(accepted).toBe(0);
    expect(peerCounts).toEqual([0]);
  });

  test("answers an offer without audio with video only, as before", async () => {
    capture.setAudioOutputEnabled(true);
    const viewer = await connectViewer(signaling, { audio: false });
    try {
      expect(viewer.answerSdp).not.toMatch(/\r?\nm=audio /);
      expect(await pollUntil(() => viewer.videoPackets() > 0, 20_000, 100)).toBe(true);
      expect(peerCounts.at(-1)).toBe(0);
    } finally {
      await viewer.close();
    }
  }, 40_000);

  test("answers inactive while audio output is off, and video still flows", async () => {
    capture.setAudioOutputEnabled(false);
    const viewer = await connectViewer(signaling, { audio: true });
    try {
      expectSilentAnswer(viewer.answerSdp);
      expect(await pollUntil(() => viewer.videoPackets() > 0, 20_000, 100)).toBe(true);
      expect(peerCounts.at(-1)).toBe(0);
      expect(viewer.audioPackets()).toEqual([]);
    } finally {
      await viewer.close();
    }
  }, 40_000);

  test("sends the pushed stereo PCM as continuous Opus without host audio devices", async () => {
    capture.setAudioOutputEnabled(true);
    const viewer = await connectViewer(signaling, { audio: true, offerDtx: true });
    try {
      expectSendingAnswer(viewer.answerSdp);
      await expectContinuousTone(viewer, probe);
      expect(viewer.videoPackets()).toBeGreaterThan(0);
      expect(peerCounts.at(-1)).toBe(1);
      expect(accepted).toBeGreaterThan(0);
      const stats = await capture.webRTCSenderStats();
      expect(stats.audio).toMatchObject({ enabled: true, peers: 1, recording: true });
      // This process holds libwebrtc. Its audio device module must not run host IO.
      // The probe itself is a HAL client: the control shows that the probe detects one.
      const [control, serveSim] = probe.hostAudioIo(["self", process.pid]);
      expect(control).toMatchObject({ halClient: true });
      expect(serveSim).toEqual({ pid: process.pid, halClient: false, input: false, output: false });
    } finally {
      await viewer.close();
    }
    expect(await pollUntil(() => peerCounts.at(-1) === 0, 15_000, 50)).toBe(true);
  }, 60_000);

  test("an offer without stereo=1 hears both channels mixed into mono", async () => {
    capture.setAudioOutputEnabled(true);
    const viewer = await connectViewer(signaling, { audio: true, stereo: false });
    try {
      expectSendingAnswer(viewer.answerSdp);
      await expectMonoMix(viewer, probe);
    } finally {
      await viewer.close();
    }
    expect(await pollUntil(() => peerCounts.at(-1) === 0, 15_000, 50)).toBe(true);
  }, 60_000);

  test("every audio peer receives the shared track", async () => {
    capture.setAudioOutputEnabled(true);
    const first = await connectViewer(signaling, { audio: true });
    const second = await connectViewer(signaling, { audio: true });
    try {
      expectSendingAnswer(first.answerSdp);
      expectSendingAnswer(second.answerSdp);
      expect(await pollUntil(() => peerCounts.at(-1) === 2, 15_000, 50)).toBe(true);
      const bothHear = () => first.audioPackets().length > 20 && second.audioPackets().length > 20;
      expect(await pollUntil(bothHear, 20_000, 50)).toBe(true);
      expect((await capture.webRTCSenderStats()).audio).toMatchObject({ peers: 2 });
      await first.close();
      expect(await pollUntil(() => peerCounts.at(-1) === 1, 15_000, 50)).toBe(true);
      const heard = second.audioPackets().length;
      expect(await pollUntil(() => second.audioPackets().length > heard + 20, 5_000, 50)).toBe(
        true,
      );
    } finally {
      await first.close();
      await second.close();
    }
    expect(await pollUntil(() => peerCounts.at(-1) === 0, 15_000, 50)).toBe(true);
  }, 60_000);

  test("answers a second audio m-line inactive", async () => {
    capture.setAudioOutputEnabled(true);
    const viewer = await connectViewer(signaling, { audio: true, extraAudio: true });
    try {
      const [first, second, ...rest] = audioSections(viewer.answerSdp);
      expect(rest).toEqual([]);
      expect(first).toMatchObject({ direction: "sendonly", ssrc: true });
      expect(second!.port === 0 || second!.direction === "inactive").toBe(true);
      expect(second!.ssrc).toBe(false);
      expect(await pollUntil(() => viewer.audioPackets().length > 20, 15_000, 50)).toBe(true);
      expect(await pollUntil(() => peerCounts.at(-1) === 1, 15_000, 50)).toBe(true);
    } finally {
      await viewer.close();
    }
    expect(await pollUntil(() => peerCounts.at(-1) === 0, 15_000, 50)).toBe(true);
  }, 60_000);
});

import { expect, test } from "bun:test";
import { createRequire } from "node:module";

import { answerAcceptsAudio } from "../../../../@expo/hub-client/src/webrtc-audio";

const EMU_SRC = "../../../../serve-emu/packages/serve-emu/src";
const requireFromHub = createRequire(new URL("../../../package.json", import.meta.url));

/**
 * Real-server integration test against the serve-emu `WebRtcPublisher` of this checkout, with
 * `node-datachannel`. Offering `video` then `audio` (both `recvonly`) negotiates video and
 * delivers video RTP, and `answerAcceptsAudio` stays false, because this publisher has no audio
 * source. Before the serve-emu audio layers, it answers audio `sendonly` without `a=ssrc:`; a
 * reviewer ran it against the audio layer's source, where it answers `inactive` and still
 * passes. The frozen old answers in the `webrtc-audio-negotiation` unit tests keep both cases
 * covered after the server layers merge. The test lives in the Hub package because Hub depends
 * on `node-datachannel` and runs serve-emu's middleware.
 *
 * @ref LLP 0032#negotiation — extra recvonly audio m-line preserves video and hides audio UI when server sends no audio
 */
test("real serve-emu WebRtcPublisher negotiates video when offered video + audio, and its answer does not accept audio", async () => {
  // oxlint-disable-next-line typescript/no-explicit-any -- serve-emu does not export internal WebRtcPublisher
  const ndc = requireFromHub("node-datachannel") as any;
  // oxlint-disable-next-line typescript/no-explicit-any -- serve-emu does not export internal WebRtcPublisher
  const { createWebRtcPublisher } = (await import(`${EMU_SRC}/webrtc-publisher.ts`)) as any;
  const publisher = await createWebRtcPublisher({
    settings: { transport: "webrtc", codec: "h264", iceServers: [], iceTransportPolicy: "all" },
    onKeyframeRequest: () => {},
  });
  const client = new ndc.PeerConnection("hub-audio-skew", {
    iceServers: [],
    forceMediaTransport: true,
    disableAutoNegotiation: true,
  });
  try {
    const video = new ndc.Video("0", "RecvOnly");
    video.addH264Codec(
      102,
      "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
    );
    const audio = new ndc.Audio("1", "RecvOnly");
    audio.addOpusCodec(111);
    const [videoTrack, audioTrack] = [client.addTrack(video), client.addTrack(audio)];
    let [videoPackets, audioPackets] = [0, 0];
    videoTrack.onMessage(() => videoPackets++);
    audioTrack.onMessage(() => audioPackets++);
    const gathered = new Promise<void>((r) =>
      client.onGatheringStateChange((s: string) => s === "complete" && r()),
    );
    client.setLocalDescription("offer");
    await gathered;
    const offer = client.localDescription();
    expect(offer?.sdp).toContain("m=video");
    expect(offer?.sdp).toContain("m=audio");
    const answer = await publisher.handleOffer({
      type: "offer",
      sdp: offer!.sdp,
      sessionId: "00000000-0000-4000-8000-0000000000a1",
    });
    expect(answerAcceptsAudio(answer.sdp)).toBe(false);
    client.setRemoteDescription(answer.sdp, answer.type);
    const openBy = Date.now() + 5_000;
    while (Date.now() < openBy && (publisher.activePeerCount === 0 || !videoTrack.isOpen())) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(publisher.activePeerCount).toBe(1);
    expect(videoTrack.isOpen()).toBe(true);
    const config = Buffer.from([
      0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, 0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80,
    ]);
    const frame = {
      type: "frame",
      data: Buffer.from([0, 0, 0, 1, 0x65, 0x88, 0x84]),
      pts: 0n,
      isConfig: false,
      isKey: true,
    };
    expect(publisher.sendFrame(frame, config).accepted).toBe(true);
    const rtpBy = Date.now() + 2_000;
    while (Date.now() < rtpBy && videoPackets === 0) await new Promise((r) => setTimeout(r, 25));
    expect(videoPackets).toBeGreaterThan(0);
    expect(audioPackets).toBe(0);
  } finally {
    client.close();
    publisher.close();
  }
});

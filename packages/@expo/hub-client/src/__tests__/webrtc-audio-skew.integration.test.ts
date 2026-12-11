import { expect, test } from "bun:test";
import { createRequire } from "node:module";

import { answerAcceptsAudio } from "../webrtc-audio";

// Dynamic path keeps `@expo/hub-client`'s typecheck independent of `serve-emu` sources.
const EMU_SRC = "../../../../serve-emu/packages/serve-emu/src";
const requireFromServeEmu = createRequire(
  new URL("../../../../serve-emu/packages/serve-emu/package.json", import.meta.url),
);

/**
 * Version-skew integration test against real `serve-emu` (`WebRtcPublisher` +
 * `node-datachannel`). Proves offering `video` (`recvonly`) followed by `audio`
 * (`recvonly`) still negotiates video while keeping the audio UI hidden.
 *
 * @ref LLP 0032#negotiation — old serve-emu answers sendonly without a=ssrc:; video works and audio UI stays hidden
 */
test("real serve-emu WebRtcPublisher negotiates video and keeps audio hidden when offered video + audio", async () => {
  // oxlint-disable-next-line typescript/no-explicit-any -- dynamic cross-package import kept outside hub-client tsconfig
  const ndc = requireFromServeEmu("node-datachannel") as any;
  // oxlint-disable-next-line typescript/no-explicit-any -- dynamic cross-package import kept outside hub-client tsconfig
  const { createWebRtcPublisher } = (await import(`${EMU_SRC}/webrtc-publisher.ts`)) as any;

  const publisher = await createWebRtcPublisher({
    settings: { transport: "webrtc", codec: "h264", iceServers: [], iceTransportPolicy: "all" },
    onKeyframeRequest: () => {},
  });
  const client = new ndc.PeerConnection("hub-client-audio-skew", {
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
    const videoTrack = client.addTrack(video);
    const audioTrack = client.addTrack(audio);

    let videoPackets = 0;
    let audioPackets = 0;
    videoTrack.onMessage(() => videoPackets++);
    audioTrack.onMessage(() => audioPackets++);

    const gathered = new Promise<void>((resolve) => {
      client.onGatheringStateChange((state: string) => {
        if (state === "complete") resolve();
      });
    });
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

    // Old serve-emu must NOT be treated as providing audio.
    expect(answerAcceptsAudio(answer.sdp)).toBe(false);

    client.setRemoteDescription(answer.sdp, answer.type);
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && (publisher.activePeerCount === 0 || !videoTrack.isOpen())) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(publisher.activePeerCount).toBe(1);
    expect(videoTrack.isOpen()).toBe(true);

    const config = Buffer.from([
      0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, 0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80,
    ]);
    const idr = Buffer.from([0, 0, 0, 1, 0x65, 0x88, 0x84]);
    const delivery = publisher.sendFrame(
      { type: "frame", data: idr, pts: 0n, isConfig: false, isKey: true },
      config,
    );
    expect(delivery.accepted).toBe(true);

    const rtpDeadline = Date.now() + 2_000;
    while (Date.now() < rtpDeadline && videoPackets === 0) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(videoPackets).toBeGreaterThan(0);
    expect(audioPackets).toBe(0);
  } finally {
    client.close();
    publisher.close();
  }
});

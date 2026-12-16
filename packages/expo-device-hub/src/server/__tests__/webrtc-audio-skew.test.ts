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

/** Each wait has its own deadline, and the test timeout is above their sum, so a failure
 * reports its own cause instead of a timeout whose still-running body fails the retry. */
const WAIT_MS = { gather: 5_000, connect: 5_000, rtp: 2_000 };
const TEST_TIMEOUT_MS = 15_000;

/**
 * The offer without the client's ICE candidates. libdatachannel's `setRemoteDescription`
 * (v0.24.5, `src/peerconnection.cpp`) gives the ICE transport the answer before it stores the
 * description that `checkFingerprint` reads [observed]. If the publisher already knows the
 * client's candidates, its ICE checks can connect in that window. Its DTLS handshake then fails
 * with "certificate verify failed", and the peer closes: 4 to 14 failures in 3,000 local runs,
 * 48 at a time, and none in 3,000 runs without the candidates. Without them, the publisher
 * reaches the client only after the client's own checks start, and libdatachannel adds those
 * after it stores the answer. In the product, libdatachannel is only the answerer, and the
 * browser sends no checks before it has the answer [inferred].
 */
function withoutCandidates(sdp: string): string {
  return sdp
    .split("\r\n")
    .filter((line) => !line.startsWith("a=candidate:") && line !== "a=end-of-candidates")
    .join("\r\n");
}

async function waitUntil(done: () => boolean, ms: number, what: () => string) {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`Timed out after ${ms} ms: ${what()}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

test(
  "real serve-emu WebRtcPublisher negotiates video when offered video + audio, and its answer does not accept audio",
  async () => {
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
      client.setLocalDescription("offer");
      await waitUntil(
        () => client.gatheringState() === "complete",
        WAIT_MS.gather,
        () => `client ICE gathering is ${client.gatheringState()}`,
      );
      const offer = client.localDescription();
      expect(offer?.sdp).toContain("m=video");
      expect(offer?.sdp).toContain("m=audio");
      const answer = await publisher.handleOffer({
        type: "offer",
        sdp: withoutCandidates(offer!.sdp),
        sessionId: "00000000-0000-4000-8000-0000000000a1",
      });
      expect(answerAcceptsAudio(answer.sdp)).toBe(false);
      client.setRemoteDescription(answer.sdp, answer.type);
      await waitUntil(
        () => publisher.activePeerCount === 1 && videoTrack.isOpen(),
        WAIT_MS.connect,
        () =>
          `publisher peers ${publisher.activePeerCount}, client ${client.state()}/` +
          `${client.iceState()}, video track open ${videoTrack.isOpen()}`,
      );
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
      await waitUntil(
        () => videoPackets > 0,
        WAIT_MS.rtp,
        () => "no video RTP",
      );
      expect(audioPackets).toBe(0);
    } finally {
      client.close();
      publisher.close();
    }
  },
  TEST_TIMEOUT_MS,
);

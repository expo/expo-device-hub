import { describe, expect, test } from "bun:test";
import {
  extractInboundAudioActive,
  hasActiveAudioSyncSource,
  sdpAnswerAcceptsAudio,
  transceiverAcceptsAudio,
} from "../client/webrtc-audio";
import { readStreamStats } from "../client/utils/webrtc-stats";

const VIDEO_SECTION = [
  "v=0",
  "o=- 1 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "m=video 9 UDP/TLS/RTP/SAVPF 96",
  "a=sendonly",
  "a=ssrc:1001 cname:video",
];

describe("sdpAnswerAcceptsAudio", () => {
  test("accepts non-zero port + sendonly/sendrecv/default + a=ssrc:", () => {
    const cases = [
      [...VIDEO_SECTION, "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=sendonly", "a=ssrc:2 cname:a"].join(
        "\r\n",
      ),
      [...VIDEO_SECTION, "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=sendrecv", "a=ssrc:2 cname:a"].join(
        "\n",
      ),
      [...VIDEO_SECTION, "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=mid:1", "a=ssrc:2 cname:a"].join(
        "\r\n",
      ),
    ];
    for (const sdp of cases) expect(sdpAnswerAcceptsAudio(sdp)).toBe(true);
  });

  test("rejects missing a=ssrc: (old serve-emu), inactive/recvonly (old serve-sim), port 0, session inactive, or absent audio", () => {
    const rejected = [
      [...VIDEO_SECTION, "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=sendonly"].join("\r\n"),
      [...VIDEO_SECTION, "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=inactive", "a=ssrc:2 cname:a"].join(
        "\r\n",
      ),
      [...VIDEO_SECTION, "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=recvonly", "a=ssrc:2 cname:a"].join(
        "\r\n",
      ),
      [...VIDEO_SECTION, "m=audio 0 UDP/TLS/RTP/SAVPF 111", "a=sendonly", "a=ssrc:2 cname:a"].join(
        "\r\n",
      ),
      [
        "v=0",
        "a=inactive",
        "m=video 9 UDP/TLS/RTP/SAVPF 96",
        "a=sendonly",
        "m=audio 9 UDP/TLS/RTP/SAVPF 111",
        "a=ssrc:2 cname:a",
      ].join("\r\n"),
      VIDEO_SECTION.join("\r\n"),
      "",
      undefined,
      null,
      // A broken or hostile server's JSON: must not throw before setRemoteDescription rejects it.
      123 as unknown as string,
      {} as unknown as string,
    ];
    for (const sdp of rejected) expect(sdpAnswerAcceptsAudio(sdp)).toBe(false);
  });
});

describe("transceiverAcceptsAudio", () => {
  test("accepts recvonly and sendrecv; rejects inactive, sendonly, stopped, null, undefined", () => {
    expect(transceiverAcceptsAudio("recvonly")).toBe(true);
    expect(transceiverAcceptsAudio("sendrecv")).toBe(true);
    // Browsers always define currentDirection; undefined means no audio transceiver.
    expect(transceiverAcceptsAudio(undefined)).toBe(false);
    expect(transceiverAcceptsAudio("inactive")).toBe(false);
    expect(transceiverAcceptsAudio("sendonly")).toBe(false);
    expect(transceiverAcceptsAudio("stopped")).toBe(false);
    expect(transceiverAcceptsAudio(null)).toBe(false);
  });
});

describe("audio stats helpers", () => {
  test("extracts inbound WebRTC audio activity from audioLevel and totalAudioEnergy", () => {
    const silent = new Map([
      ["v", { type: "inbound-rtp", kind: "video", audioLevel: 0.9 }],
      [
        "a",
        {
          type: "inbound-rtp",
          kind: "audio",
          audioLevel: 0.001,
          totalAudioEnergy: 0,
          totalSamplesDuration: 1,
        },
      ],
    ]) as unknown as RTCStatsReport;
    const first = extractInboundAudioActive(silent, null);
    expect(first.active).toBe(false);

    const loud = new Map([
      [
        "a",
        {
          type: "inbound-rtp",
          kind: "audio",
          audioLevel: 0.25,
          totalAudioEnergy: 0.1,
          totalSamplesDuration: 2,
        },
      ],
    ]) as unknown as RTCStatsReport;
    expect(extractInboundAudioActive(loud, first.energy).active).toBe(true);
  });

  test("readStreamStats keeps video codec fallback when audio/opus codec stat is also present", () => {
    const report = new Map<string, Record<string, unknown>>([
      ["c-v", { type: "codec", id: "c-v", mimeType: "video/H264" }],
      ["c-a", { type: "codec", id: "c-a", mimeType: "audio/opus" }],
      ["in-v", { type: "inbound-rtp", kind: "video", framesDecoded: 10 }],
    ]) as unknown as RTCStatsReport;
    expect(readStreamStats(report, 1000).codec).toBe("video/H264");
  });

  test("hasActiveAudioSyncSource detects recent audible RFC 6464 audio levels and ignores stale/video/silent", () => {
    const now = 1_800_000_000_000;
    const makePeer = (
      receivers: Array<{
        kind: string;
        sources: Array<{ audioLevel?: number; timestamp?: number }>;
      }>,
    ) =>
      ({
        getReceivers: () =>
          receivers.map((r) => ({
            track: { kind: r.kind },
            getSynchronizationSources: () => r.sources,
          })),
      }) as unknown as RTCPeerConnection;

    expect(hasActiveAudioSyncSource(null, now)).toBe(false);
    expect(
      hasActiveAudioSyncSource(
        makePeer([{ kind: "video", sources: [{ audioLevel: 0.9, timestamp: now }] }]),
        now,
      ),
    ).toBe(false);
    expect(
      hasActiveAudioSyncSource(
        makePeer([{ kind: "audio", sources: [{ audioLevel: 0.002, timestamp: now }] }]),
        now,
      ),
    ).toBe(false);
    expect(
      hasActiveAudioSyncSource(
        makePeer([{ kind: "audio", sources: [{ audioLevel: Number.NaN, timestamp: now }] }]),
        now,
      ),
    ).toBe(false);
    expect(
      hasActiveAudioSyncSource(
        makePeer([{ kind: "audio", sources: [{ audioLevel: 0.5, timestamp: now - 5_000 }] }]),
        now,
      ),
    ).toBe(false);
    expect(
      hasActiveAudioSyncSource(
        makePeer([{ kind: "audio", sources: [{ audioLevel: 0.5, timestamp: now - 500 }] }]),
        now,
      ),
    ).toBe(true);
    // Page-relative DOMHighResTimeStamp clocks (e.g. performance.now()) also respect staleness.
    expect(
      hasActiveAudioSyncSource(
        makePeer([{ kind: "audio", sources: [{ audioLevel: 0.5, timestamp: 1_000 }] }]),
        now,
        5_000,
      ),
    ).toBe(false);
    expect(
      hasActiveAudioSyncSource(
        makePeer([{ kind: "audio", sources: [{ audioLevel: 0.5, timestamp: 4_500 }] }]),
        now,
        5_000,
      ),
    ).toBe(true);
  });
});

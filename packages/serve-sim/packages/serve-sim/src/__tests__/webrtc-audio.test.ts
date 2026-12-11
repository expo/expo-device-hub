import { describe, expect, test } from "bun:test";
import {
  AUDIO_VOLUME_STORAGE_KEY,
  DEFAULT_AUDIO_VOLUME,
  clampAudioVolume,
  extractInboundAudioActive,
  loadSavedAudioVolume,
  measureTimeDomainRms,
  saveAudioVolume,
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
    ];
    for (const sdp of rejected) expect(sdpAnswerAcceptsAudio(sdp)).toBe(false);
  });
});

describe("transceiverAcceptsAudio", () => {
  test("accepts recvonly, sendrecv, and undefined; rejects inactive, sendonly, stopped, null", () => {
    expect(transceiverAcceptsAudio("recvonly")).toBe(true);
    expect(transceiverAcceptsAudio("sendrecv")).toBe(true);
    expect(transceiverAcceptsAudio(undefined)).toBe(true);
    expect(transceiverAcceptsAudio("inactive")).toBe(false);
    expect(transceiverAcceptsAudio("sendonly")).toBe(false);
    expect(transceiverAcceptsAudio("stopped")).toBe(false);
    expect(transceiverAcceptsAudio(null)).toBe(false);
  });
});

describe("audio volume persistence", () => {
  test("clamps volume, remembers per browser without storing mute, and ignores throwing storage", () => {
    expect(clampAudioVolume(-0.5)).toBe(0);
    expect(clampAudioVolume(1.5)).toBe(1);
    expect(clampAudioVolume(Number.NaN)).toBe(DEFAULT_AUDIO_VOLUME);

    const backing = new Map<string, string>();
    const storage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        backing.set(key, value);
      },
    };
    expect(loadSavedAudioVolume(storage)).toBe(DEFAULT_AUDIO_VOLUME);
    saveAudioVolume(0.42, storage);
    expect(loadSavedAudioVolume(storage)).toBe(0.42);
    expect([...backing.keys()]).toEqual([AUDIO_VOLUME_STORAGE_KEY]);

    backing.set(AUDIO_VOLUME_STORAGE_KEY, "bad");
    expect(loadSavedAudioVolume(storage)).toBe(DEFAULT_AUDIO_VOLUME);

    const broken = {
      getItem() {
        throw new Error("SecurityError");
      },
      setItem() {
        throw new Error("QuotaExceededError");
      },
    };
    expect(loadSavedAudioVolume(broken)).toBe(DEFAULT_AUDIO_VOLUME);
    expect(() => saveAudioVolume(0.5, broken)).not.toThrow();
  });
});

describe("audio activity measurement", () => {
  test("computes RMS and extracts inbound WebRTC audio stats", () => {
    expect(measureTimeDomainRms(new Float32Array(0))).toBe(0);
    expect(measureTimeDomainRms(new Float32Array([0.5, -0.5, 0.5, -0.5]))).toBeCloseTo(0.5, 5);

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
});

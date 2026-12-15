import { describe, expect, test } from "bun:test";

import { type SkewResult, skewFailures } from "./audio-skew";

const passing: SkewResult = {
  offer: "v=0\r\nm=video 9 X 102\r\na=recvonly\r\nm=audio 9 X 111\r\na=recvonly\r\n",
  answer: "",
  answerAcceptsAudio: false,
  connectionState: "connected",
  framesDecoded: 3,
  audioPackets: 0,
  audioTrackShown: false,
  controlShown: false,
  videoMuted: true,
  errors: [],
};

describe("audio skew E2E checks", () => {
  test("pass when video plays and no audio is reported", () => {
    expect(skewFailures(passing)).toEqual([]);
  });

  test("fail for each broken expectation", () => {
    const cases: Array<[Partial<SkewResult>, string]> = [
      [{ offer: "v=0\r\nm=audio 9 X 111\r\na=recvonly\r\nm=video 9 X 1\r\n" }, "m=video before"],
      [{ offer: "v=0\r\nm=video 9 X 102\r\nm=audio 9 X 111\r\na=sendrecv\r\n" }, "recvonly"],
      [
        {
          offer:
            "v=0\r\nm=video 9 X 102\r\nm=audio 9 X 111\r\na=sendrecv\r\nm=application 9 X\r\na=recvonly\r\n",
        },
        "recvonly",
      ],
      [{ connectionState: "failed" }, "connect"],
      [{ framesDecoded: 0 }, "decode"],
      [{ videoMuted: false }, "muted"],
      [{ answerAcceptsAudio: true }, "this server sends audio"],
      [{ audioTrackShown: true }, "no device audio track"],
      [{ controlShown: true }, "no audio control"],
      [{ errors: ["boom"] }, "boom"],
    ];
    for (const [change, message] of cases) {
      const failures = skewFailures({ ...passing, ...change });
      expect(failures).toHaveLength(1);
      expect(failures[0]).toContain(message);
    }
  });
});

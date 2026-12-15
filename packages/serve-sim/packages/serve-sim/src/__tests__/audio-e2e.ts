// Shared by the device audio e2e suites (LLP 0032). A werift peer receives the Opus RTP,
// and a small C probe decodes it with AudioToolbox, so the runs need no ffmpeg.
import { expect } from "bun:test";
import { execFileSync, spawnSync } from "child_process";
import { join } from "path";
import { RTCPeerConnection, RTCRtpCodecParameters } from "werift";

import { pollUntil } from "./helpers";

const PROBE_SOURCE = join(import.meta.dir, "fixtures/audio-probe.c");
// LLP 0032 negotiation item 7: a different tone on each channel shows that left and right
// stay apart from the helper to the decoder.
export const TONE_HZ = 1_000;
export const RIGHT_TONE_HZ = 1_500;

type AudioSection = { port: number; direction: string; ssrc: boolean; fmtp: string[] } | null;

export function audioSection(sdp: string): AudioSection {
  return audioSections(sdp)[0] ?? null;
}

export function audioSections(sdp: string): NonNullable<AudioSection>[] {
  return sdp
    .split(/\r?\nm=/)
    .slice(1)
    .filter((section) => section.startsWith("audio "))
    .map(parseAudioSection);
}

function parseAudioSection(audio: string): NonNullable<AudioSection> {
  const lines = audio.split(/\r?\n/);
  const direction =
    lines.find((line) => /^a=(sendonly|recvonly|sendrecv|inactive)$/.test(line))?.slice(2) ?? "";
  return {
    port: Number(lines[0]!.split(" ")[1]),
    direction,
    ssrc: lines.some((line) => line.startsWith("a=ssrc:")),
    fmtp: lines.filter((line) => line.startsWith("a=fmtp:")),
  };
}

/**
 * LLP 0032 negotiation: a server that sends audio answers sendonly with an SSRC, no DTX,
 * and stereo Opus.
 */
export function expectSendingAnswer(sdp: string): void {
  const audio = audioSection(sdp);
  expect(audio).not.toBeNull();
  expect(audio!.port).toBeGreaterThan(0);
  expect(audio!.direction).toBe("sendonly");
  expect(audio!.ssrc).toBe(true);
  expect(audio!.fmtp.join("\n")).not.toContain("usedtx=1");
  const opus = audio!.fmtp.find((line) => line.startsWith("a=fmtp:111 "));
  expect(opus).toBeDefined();
  const parameters = opus!.slice("a=fmtp:111 ".length).split(";");
  expect(parameters).toContain("stereo=1");
  expect(parameters).toContain("sprop-stereo=1");
}

/** A server that does not send audio answers inactive or rejects the m-line. */
export function expectSilentAnswer(sdp: string): void {
  const audio = audioSection(sdp);
  expect(audio).not.toBeNull();
  expect(audio!.port === 0 || audio!.direction === "inactive").toBe(true);
  expect(audio!.ssrc).toBe(false);
}

/** Power of `hz` in `samples`, by the Goertzel algorithm. */
function tonePower(samples: Float32Array, hz: number): number {
  const coefficient = 2 * Math.cos((2 * Math.PI * hz) / 48_000);
  let previous = 0;
  let beforePrevious = 0;
  for (const sample of samples) {
    const current = sample + coefficient * previous - beforePrevious;
    beforePrevious = previous;
    previous = current;
  }
  return (
    previous * previous + beforePrevious * beforePrevious - coefficient * previous * beforePrevious
  );
}

type ReceivedAudio = { timestamp: number; payload: Buffer };

export type Viewer = {
  sessionId: string;
  answerSdp: string;
  videoPackets(): number;
  audioPackets(): ReceivedAudio[];
  close(): Promise<void>;
};

export type Signaling = {
  offer(body: { type: "offer"; sdp: string; sessionId: string; codec: "vp8" }): Promise<string>;
  close(sessionId: string): Promise<void>;
};

/**
 * A receive-only peer. `audio: false` makes the offer of a browser from before audio.
 * The offer asks for stereo Opus, as the browser does (LLP 0032); `stereo: false` does not.
 */
export async function connectViewer(
  signaling: Signaling,
  options: { audio: boolean; offerDtx?: boolean; extraAudio?: boolean; stereo?: boolean },
): Promise<Viewer> {
  const stereo = options.stereo ?? true;
  const pc = new RTCPeerConnection({
    codecs: {
      video: [
        new RTCRtpCodecParameters({ mimeType: "video/VP8", clockRate: 90000, payloadType: 96 }),
      ],
      audio: [
        new RTCRtpCodecParameters({
          mimeType: "audio/opus",
          clockRate: 48000,
          channels: 2,
          payloadType: 111,
          // What browsers offer, so the fmtp line exists for `offerDtx`.
          parameters: `minptime=10;useinbandfec=1${stereo ? ";stereo=1" : ""}`,
        }),
      ],
    },
  });
  let video = 0;
  const audio: ReceivedAudio[] = [];
  pc.addTransceiver("video", { direction: "recvonly" }).onTrack.subscribe((track) => {
    track.onReceiveRtp.subscribe(() => {
      video += 1;
    });
  });
  if (options.audio) {
    pc.addTransceiver("audio", { direction: "recvonly" }).onTrack.subscribe((track) => {
      track.onReceiveRtp.subscribe((rtp) => {
        audio.push({ timestamp: rtp.header.timestamp, payload: Buffer.from(rtp.payload) });
      });
    });
  }
  // A second audio m-line, which a well-behaved browser never sends.
  if (options.extraAudio) pc.addTransceiver("audio", { direction: "recvonly" });
  await pc.setLocalDescription(await pc.createOffer());
  let sdp = pc.localDescription!.sdp;
  // Ask for DTX, as a receiver may: the server must still send packets during silence.
  if (options.offerDtx) {
    sdp = sdp.replace(/(a=fmtp:111 [^\r\n]*)/, "$1;usedtx=1");
    if (!sdp.includes("usedtx=1")) throw new Error("the offer has no Opus fmtp line for usedtx");
  }
  const sessionId = crypto.randomUUID();
  let answerSdp: string;
  try {
    answerSdp = await signaling.offer({ type: "offer", sdp, sessionId, codec: "vp8" });
  } catch (error) {
    await pc.close();
    throw error;
  }
  await pc.setRemoteDescription({ type: "answer", sdp: answerSdp });
  let closed = false;
  return {
    sessionId,
    answerSdp,
    videoPackets: () => video,
    audioPackets: () => audio,
    async close() {
      if (closed) return;
      closed = true;
      await signaling.close(sessionId);
      await pc.close();
    },
  };
}

type HostAudioIo = { pid: number; halClient: boolean; input: boolean; output: boolean };

export type AudioProbe = {
  /** Interleaved when `channels` is 2. */
  decodeOpus(packets: Buffer[], channels: 1 | 2): Float32Array;
  /** Whether each process is a Core Audio client, and whether it runs input or output IO. */
  hostAudioIo(pids: (number | "self")[]): HostAudioIo[];
};

export function buildAudioProbe(dir: string): AudioProbe {
  const probe = join(dir, "audio-probe");
  execFileSync(
    "xcrun",
    [
      "clang",
      "-O2",
      "-o",
      probe,
      PROBE_SOURCE,
      "-framework",
      "CoreAudio",
      "-framework",
      "AudioToolbox",
    ],
    { stdio: "pipe" },
  );
  return {
    decodeOpus(packets, channels) {
      const framed = Buffer.concat(
        packets.flatMap((payload) => {
          const length = Buffer.alloc(4);
          length.writeUInt32LE(payload.length);
          return [length, payload];
        }),
      );
      const pcm = execFileSync(probe, ["decode-opus", String(channels)], {
        input: framed,
        maxBuffer: 64 << 20,
      });
      return new Float32Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.length / 4));
    },
    hostAudioIo(pids) {
      const out = execFileSync(probe, ["process", ...pids.map(String)], { encoding: "utf8" });
      return out
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as HostAudioIo);
    },
  };
}

export function descendantPids(pid: number): number[] {
  const out = spawnSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).stdout ?? "";
  const children = out.split("\n").filter(Boolean).map(Number);
  return [pid, ...children.flatMap(descendantPids)];
}

/**
 * Three seconds of a source that alternates 500 ms of 0.5-amplitude tones (TONE_HZ on the
 * left, RIGHT_TONE_HZ on the right) with 500 ms of zeros: a packet for every 20 ms, also in
 * the silence, and each tone decodes intact on its own channel. RTP timestamps measure the
 * sender. Arrival times would measure the test process instead.
 */
export async function expectContinuousTone(viewer: Viewer, probe: AudioProbe): Promise<void> {
  const packets = await firstPackets(viewer);
  // 960 ticks of the 48 kHz RTP clock is one 20 ms Opus frame. DTX skips at least 400 ms
  // (19,200 ticks) of silence. A few lost UDP packets skip 1,920 or 2,880.
  const steps = packets
    .slice(1)
    .map((packet, index) => (packet.timestamp - packets[index]!.timestamp) >>> 0);
  expect(steps.filter((step) => step !== 960).length).toBeLessThanOrEqual(3);
  expect(Math.max(...steps)).toBeLessThanOrEqual(960 * 3);
  expect(Math.min(...steps)).toBe(960);

  // The stereo flag of each packet's TOC byte (RFC 6716, section 3.1): the encoder sent 2 channels.
  expect(packets.filter((packet) => !isStereoPacket(packet)).length).toBe(0);
  const pcm = probe.decodeOpus(
    packets.map((packet) => packet.payload),
    2,
  );
  expect(pcm.length).toBeGreaterThan(48_000 * 2 * 2);
  expectTone(channel(pcm, 0), TONE_HZ, RIGHT_TONE_HZ);
  expectTone(channel(pcm, 1), RIGHT_TONE_HZ, TONE_HZ);
}

/** A peer whose offer has no stereo=1 hears both channels mixed into one. */
export async function expectMonoMix(viewer: Viewer, probe: AudioProbe): Promise<void> {
  const packets = await firstPackets(viewer);
  expect(packets.filter(isStereoPacket).length).toBe(0);
  const pcm = probe.decodeOpus(
    packets.map((packet) => packet.payload),
    1,
  );
  expect(pcm.length).toBeGreaterThan(48_000 * 2);
  for (const hz of [TONE_HZ, RIGHT_TONE_HZ]) {
    for (const other of [500, 750, 1_250, 2_000]) {
      expect(tonePower(pcm, hz)).toBeGreaterThan(tonePower(pcm, other) * 50);
    }
  }
}

async function firstPackets(viewer: Viewer): Promise<ReceivedAudio[]> {
  const count = 150;
  expect(await pollUntil(() => viewer.audioPackets().length >= count, 30_000, 50)).toBe(true);
  return viewer.audioPackets().slice(0, count);
}

function isStereoPacket(packet: ReceivedAudio): boolean {
  return (packet.payload[0]! & 0x04) !== 0;
}

function channel(interleaved: Float32Array, index: number): Float32Array {
  return interleaved.filter((_, sample) => sample % 2 === index);
}

/** `hz` is clearly present at its level, and `absent` (the other channel's tone) is not. */
function expectTone(samples: Float32Array, hz: number, absent: number): void {
  const peak = samples.reduce((max, value) => Math.max(max, Math.abs(value)), 0);
  // Gain control or noise suppression would change the level.
  expect(peak).toBeGreaterThan(0.3);
  expect(peak).toBeLessThan(0.7);
  const tone = tonePower(samples, hz);
  for (const other of [absent, 500, 750, 1_250, 2_000]) {
    expect(tone).toBeGreaterThan(tonePower(samples, other) * 50);
  }
}

/** Interleaved float32 stereo, 480 frames, matching the helper contract. */
export function toneChunk(index: number, alternate: boolean): Buffer {
  const buffer = Buffer.alloc(480 * 8);
  for (let frame = 0; frame < 480; frame += 1) {
    const sample = index * 480 + frame;
    const silent = alternate && Math.floor(sample / 24_000) % 2 === 1;
    const wave = (hz: number) =>
      silent ? 0 : 0.5 * Math.sin((2 * Math.PI * hz * sample) / 48_000);
    buffer.writeFloatLE(wave(TONE_HZ), frame * 8);
    buffer.writeFloatLE(wave(RIGHT_TONE_HZ), frame * 8 + 4);
  }
  return buffer;
}

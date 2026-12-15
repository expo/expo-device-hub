import { describe, expect, test } from "bun:test";
import type nodeDataChannel from "node-datachannel";
import { createEmulatorAudioSource } from "../src/emulator-audio.ts";
import {
  setAudioDirections,
  injectVideoSsrc,
  selectOpusMedia,
  setOpusStereo,
  type WebRtcAudioSource,
  WebRtcPublisher,
} from "../src/webrtc-publisher.ts";

const SESSION = "00000000-0000-4000-8000-000000000000";
const SESSION_2 = "00000000-0000-4000-8000-000000000001";

const VIDEO_OFFER = [
  "v=0",
  "a=group:BUNDLE 0 1",
  "m=video 9 UDP/TLS/RTP/SAVPF 102",
  "a=mid:0",
  "a=recvonly",
  "a=rtpmap:102 H264/90000",
  "a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
];
// What a browser adds with addTransceiver("audio", { direction: "recvonly" }) after video.
const AUDIO_OFFER = [
  "m=audio 9 UDP/TLS/RTP/SAVPF 111 63 9",
  "a=mid:1",
  "a=recvonly",
  "a=rtpmap:111 opus/48000/2",
  "a=fmtp:111 minptime=10;useinbandfec=1",
  "a=rtpmap:63 red/48000/2",
  "a=rtpmap:9 G722/8000",
];
const OFFER_WITH_AUDIO = [...VIDEO_OFFER, ...AUDIO_OFFER].join("\r\n");
const OFFER_VIDEO_ONLY = VIDEO_OFFER.join("\r\n").replace("a=group:BUNDLE 0 1", "a=group:BUNDLE 0");

// node-datachannel reciprocates every recvonly m-line as sendonly, without a=ssrc.
const ANSWER_VIDEO = ["m=video 9 UDP/TLS/RTP/SAVPF 102", "a=mid:0", "a=sendonly"];
const ANSWER_AUDIO = ["m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=mid:1", "a=sendonly"];
const ANSWER_WITH_AUDIO = ["v=0", "a=group:BUNDLE 0 1", ...ANSWER_VIDEO, ...ANSWER_AUDIO].join(
  "\r\n",
);
const ANSWER_VIDEO_ONLY = ["v=0", "a=group:BUNDLE 0", ...ANSWER_VIDEO].join("\r\n");

class FakeHandler {
  readonly chain: FakeHandler[] = [];
  addToChain(handler: FakeHandler): void {
    this.chain.push(handler);
  }
}

class FakeConfig {
  timestamp = 0;
  constructor(
    readonly ssrc: number,
    readonly cname: string,
    readonly payloadType: number,
    readonly clockRate: number,
  ) {}
}

class FakeRtpPacketizer extends FakeHandler {
  constructor(readonly config: FakeConfig) {
    super();
  }
}

class FakeTrack {
  handler: FakeHandler | null = null;
  readonly sent: { bytes: number[]; timestamp: number | null }[] = [];
  sendResult = true;
  sendThrows = false;
  closed = false;
  #onOpen: (() => void) | null = null;
  #onClosed: (() => void) | null = null;
  #onError: ((err: string) => void) | null = null;

  constructor(readonly trackMid: string) {}

  mid(): string {
    return this.trackMid;
  }
  close(): void {
    this.closed = true;
  }
  sendMessageBinary(message: Buffer): boolean {
    if (this.sendThrows) throw new Error("track send failed");
    const config = (this.handler as FakeRtpPacketizer | null)?.config;
    this.sent.push({ bytes: [...message], timestamp: config?.timestamp ?? null });
    return this.sendResult;
  }
  isOpen(): boolean {
    return !this.closed;
  }
  onOpen(cb: () => void): void {
    this.#onOpen = cb;
  }
  onClosed(cb: () => void): void {
    this.#onClosed = cb;
  }
  onError(cb: (err: string) => void): void {
    this.#onError = cb;
  }
  setMediaHandler(handler: FakeHandler): void {
    this.handler = handler;
  }
  open(): void {
    this.#onOpen?.();
  }
  fireClosed(): void {
    this.closed = true;
    this.#onClosed?.();
  }
  fireError(err: string): void {
    this.#onError?.(err);
  }
}

class FakePeerConnection {
  static instances: FakePeerConnection[] = [];
  static answer = ANSWER_WITH_AUDIO;
  readonly tracks: FakeTrack[] = [];
  closed = false;
  #onTrack: ((track: FakeTrack) => void) | null = null;
  #onLocalDescription: ((sdp: string, type: string) => void) | null = null;

  constructor() {
    FakePeerConnection.instances.push(this);
  }
  onTrack(cb: (track: FakeTrack) => void): void {
    this.#onTrack = cb;
  }
  onStateChange(): void {}
  onIceStateChange(): void {}
  onGatheringStateChange(): void {}
  onLocalDescription(cb: (sdp: string, type: string) => void): void {
    this.#onLocalDescription = cb;
  }
  setRemoteDescription(sdp: string): void {
    for (const mid of sdp.match(/^a=mid:\S+$/gm) ?? []) {
      const track = new FakeTrack(mid.slice(6));
      this.tracks.push(track);
      this.#onTrack?.(track);
    }
  }
  setLocalDescription(type: string): void {
    setTimeout(() => this.#onLocalDescription?.(FakePeerConnection.answer, type), 0);
  }
  gatheringState(): string {
    return "complete";
  }
  localDescription() {
    return { type: "answer", sdp: FakePeerConnection.answer };
  }
  getSelectedCandidatePair() {
    return null;
  }
  close(): void {
    this.closed = true;
  }
  track(mid: string): FakeTrack {
    return this.tracks.find((track) => track.trackMid === mid)!;
  }
}

const fakeNdc = {
  PeerConnection: FakePeerConnection,
  RtpPacketizationConfig: FakeConfig,
  H264RtpPacketizer: class extends FakeHandler {},
  RtpPacketizer: FakeRtpPacketizer,
  RtcpSrReporter: FakeHandler,
  RtcpNackResponder: FakeHandler,
} as unknown as typeof nodeDataChannel;

class FakeAudioSource implements WebRtcAudioSource {
  availableCalls = 0;
  lastSignal: AbortSignal | undefined;
  listeners = new Set<(packet: Buffer) => void>();
  subscribeCalls = 0;
  closed = false;
  constructor(readonly answer: boolean | Error | Promise<boolean> = true) {}

  async available(signal?: AbortSignal): Promise<boolean> {
    this.availableCalls++;
    this.lastSignal = signal;
    if (this.answer instanceof Error) throw this.answer;
    return this.answer;
  }
  subscribe(listener: (packet: Buffer) => void): () => void {
    this.subscribeCalls++;
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  close(): void {
    this.closed = true;
  }
  snapshot() {
    return { listeners: this.listeners.size };
  }
  emit(packet: Buffer): void {
    for (const listener of this.listeners) listener(packet);
  }
}

/** Fails instead of hanging when an offer waits for an audio check that never settles. */
function settled<T>(promise: Promise<T>, ms = 1000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`offer did not settle within ${ms} ms`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

function publisherWith(audio?: WebRtcAudioSource) {
  FakePeerConnection.instances = [];
  FakePeerConnection.answer = ANSWER_WITH_AUDIO;
  return new WebRtcPublisher(fakeNdc, {
    settings: { transport: "webrtc", codec: "h264", iceServers: [], iceTransportPolicy: "all" },
    onKeyframeRequest: () => {},
    ...(audio ? { audio } : {}),
  });
}

function section(sdp: string, kind: "video" | "audio"): string[] {
  const lines = sdp.split("\r\n");
  const start = lines.findIndex((line) => line.startsWith(`m=${kind} `));
  const end = lines.findIndex((line, index) => index > start && line.startsWith("m="));
  return lines.slice(start, end === -1 ? undefined : end);
}

const frame = (isKey: boolean) => ({
  type: "frame" as const,
  data: Buffer.from([isKey ? 1 : 0]),
  pts: 0n,
  isConfig: false,
  isKey,
});

describe("selectOpusMedia", () => {
  test("picks the browser's Opus payload type on a receivable audio m-line", () => {
    expect(selectOpusMedia(OFFER_WITH_AUDIO)).toEqual({ payloadType: 111, mid: "1" });
  });

  test("returns null without a usable audio m-line", () => {
    expect(selectOpusMedia(OFFER_VIDEO_ONLY)).toBeNull();
    expect(selectOpusMedia(OFFER_WITH_AUDIO.replace("m=audio 9", "m=audio 0"))).toBeNull();
    for (const direction of ["sendonly", "inactive"]) {
      const offer = OFFER_WITH_AUDIO.replace(/(a=mid:1\r\n)a=recvonly/, `$1a=${direction}`);
      expect(selectOpusMedia(offer)).toBeNull();
    }
    // An Opus rtpmap for a payload type that the m-line does not list.
    expect(selectOpusMedia(OFFER_WITH_AUDIO.replace("111 63 9", "63 9"))).toBeNull();
    expect(selectOpusMedia(OFFER_WITH_AUDIO.replace("opus/48000/2", "opus/48000/1"))).toBeNull();
  });

  test("skips an audio m-line without Opus and takes the next one", () => {
    const offer = [
      ...VIDEO_OFFER,
      "m=audio 9 UDP/TLS/RTP/SAVPF 9",
      "a=mid:1",
      "a=recvonly",
      "a=rtpmap:9 G722/8000",
      "m=audio 9 UDP/TLS/RTP/SAVPF 96",
      "a=mid:2",
      "a=sendrecv",
      "a=rtpmap:96 opus/48000/2",
    ].join("\r\n");
    expect(selectOpusMedia(offer)).toEqual({ payloadType: 96, mid: "2" });
  });
});

describe("setAudioDirections", () => {
  test("marks every audio section inactive except the kept mid, and leaves video alone", () => {
    const answer = [...ANSWER_VIDEO, ...ANSWER_AUDIO, "m=audio 9 RTP 0", "a=mid:2"].join("\r\n");
    const result = setAudioDirections(answer);
    expect(result).toBe(
      [
        ...ANSWER_VIDEO,
        "m=audio 9 UDP/TLS/RTP/SAVPF 111",
        "a=mid:1",
        "a=inactive",
        "m=audio 9 RTP 0",
        "a=mid:2",
        "a=inactive",
      ].join("\r\n"),
    );
    expect(setAudioDirections(answer, "1")).toContain("a=mid:1\r\na=sendonly");
  });

  test("answers the kept mid sendonly also for a sendrecv offer or a missing direction", () => {
    const sendrecv = [...ANSWER_VIDEO, "m=audio 9 RTP 111", "a=mid:1", "a=sendrecv"].join("\r\n");
    expect(setAudioDirections(sendrecv, "1")).toBe(sendrecv.replace("a=sendrecv", "a=sendonly"));
    const noDirection = [...ANSWER_VIDEO, "m=audio 9 RTP 111", "a=mid:1", "a=rtcp-mux"].join(
      "\r\n",
    );
    expect(section(setAudioDirections(noDirection, "1"), "audio")).toEqual([
      "m=audio 9 RTP 111",
      "a=mid:1",
      "a=sendonly",
      "a=rtcp-mux",
    ]);
  });

  test("puts a missing direction after the m= line when the section has no mid", () => {
    expect(setAudioDirections("v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n")).toBe(
      "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=inactive\r\n",
    );
    // node-datachannel puts c= right after m=; RFC 8866 puts i=, c=, b= and k= before a= lines.
    expect(
      setAudioDirections("m=audio 9 RTP 111\r\nc=IN IP4 0.0.0.0\r\nb=AS:64\r\na=rtcp-mux"),
    ).toBe("m=audio 9 RTP 111\r\nc=IN IP4 0.0.0.0\r\nb=AS:64\r\na=inactive\r\na=rtcp-mux");
  });

  test("removes the a=msid that node-datachannel echoes for a sendrecv offer", () => {
    const answer = [
      ...ANSWER_VIDEO,
      "m=audio 9 RTP 111",
      "a=mid:1",
      "a=sendrecv",
      "a=msid:browser-stream browser-track",
    ].join("\r\n");
    const result = setAudioDirections(answer, "1");
    expect(result).not.toContain("a=msid:");
    expect(section(result, "audio")).toEqual(["m=audio 9 RTP 111", "a=mid:1", "a=sendonly"]);
  });

  test("keeps the line endings of the answer", () => {
    expect(setAudioDirections(ANSWER_AUDIO.join("\n"))).toBe(
      "m=audio 9 UDP/TLS/RTP/SAVPF 111\na=mid:1\na=inactive",
    );
  });
});

describe("setOpusStereo", () => {
  test("sets stereo=1 and sprop-stereo=1 on the sent Opus fmtp only", () => {
    // node-datachannel copies the offer's fmtp into the answer; Chrome offers no stereo=1.
    const answer = [
      ...ANSWER_VIDEO,
      ...["m=audio 9 RTP 111 63", "a=mid:1", "a=sendonly", "a=rtpmap:111 opus/48000/2"],
      ...["a=fmtp:111 minptime=10;stereo=0;useinbandfec=1", "a=fmtp:63 111/111"],
      ...["m=audio 9 RTP 111", "a=mid:2", "a=rtpmap:111 opus/48000/2", "a=fmtp:111 minptime=10"],
    ].join("\r\n");
    const result = setOpusStereo(answer, "1", 111);
    expect(section(result, "audio")).toContain(
      "a=fmtp:111 minptime=10;stereo=1;useinbandfec=1;sprop-stereo=1",
    );
    expect(result).toContain("a=fmtp:63 111/111\r\nm=audio 9 RTP 111");
    expect(result.endsWith("a=fmtp:111 minptime=10")).toBe(true);
  });

  test("merges repeated fmtp lines and parameters into one line, so no stereo=0 is left", () => {
    const answer = ["m=audio 9 RTP 111", "a=mid:1", "a=fmtp:111 minptime=10;stereo=0;STEREO=0"];
    answer.push("a=rtcp-mux", "a=fmtp:111 useinbandfec=1;stereo=0;sprop-stereo=0;sprop-stereo=1");
    expect(setOpusStereo(answer.join("\r\n"), "1", 111).split("\r\n")).toEqual([
      ...answer.slice(0, 2),
      "a=fmtp:111 minptime=10;stereo=1;useinbandfec=1;sprop-stereo=1",
      "a=rtcp-mux",
    ]);
  });

  test("adds the fmtp after the Opus rtpmap, or at the section end, and keeps line endings", () => {
    const answer = ["m=audio 9 RTP 111", "a=mid:1", "a=rtpmap:111 opus/48000/2", "a=rtcp-mux"];
    expect(setOpusStereo(answer.join("\n"), "1", 111)).toBe(
      [...answer.slice(0, 3), "a=fmtp:111 stereo=1;sprop-stereo=1", "a=rtcp-mux"].join("\n"),
    );
    expect(setOpusStereo("m=audio 9 RTP 111\na=mid:1\n", "1", 111)).toBe(
      "m=audio 9 RTP 111\na=mid:1\na=fmtp:111 stereo=1;sprop-stereo=1\n",
    );
  });
});

describe("WebRtcPublisher audio", () => {
  test("answers an offer without audio exactly as before, and never asks the source", async () => {
    const source = new FakeAudioSource();
    const publisher = publisherWith(source);
    FakePeerConnection.answer = ANSWER_VIDEO_ONLY;
    const answer = await publisher.handleOffer({
      type: "offer",
      sdp: OFFER_VIDEO_ONLY,
      sessionId: SESSION,
    });
    const pc = FakePeerConnection.instances[0]!;
    const videoSsrc = Number(/a=ssrc:(\d+) /.exec(answer.sdp)![1]);
    expect(answer.sdp).toBe(injectVideoSsrc(ANSWER_VIDEO_ONLY, "0", videoSsrc));
    expect(source.availableCalls).toBe(0);
    expect(pc.tracks).toHaveLength(1);
    publisher.close();
  });

  for (const [name, source] of [
    ["no audio source", undefined],
    ["a source that is unavailable", new FakeAudioSource(false)],
    ["a source whose check throws", new FakeAudioSource(new Error("probe failed"))],
  ] as const) {
    test(`answers audio inactive with ${name}, and video still sends`, async () => {
      const publisher = publisherWith(source);
      const answer = await publisher.handleOffer({
        type: "offer",
        sdp: OFFER_WITH_AUDIO,
        sessionId: SESSION,
      });
      expect(section(answer.sdp, "audio")).toEqual([
        "m=audio 9 UDP/TLS/RTP/SAVPF 111",
        "a=mid:1",
        "a=inactive",
      ]);
      expect(section(answer.sdp, "video")).toContain("a=sendonly");
      expect(answer.sdp).toMatch(/a=mid:0\r\na=ssrc:\d+ cname:serve-emu/);
      const pc = FakePeerConnection.instances[0]!;
      expect(pc.track("1").closed).toBe(true);
      pc.track("0").open();
      expect(publisher.sendFrame(frame(true), null).accepted).toBe(true);
      publisher.close();
    });
  }

  test("answers audio sendonly with its own SSRC, and sends Opus with 48 kHz timestamps", async () => {
    const source = new FakeAudioSource();
    const publisher = publisherWith(source);
    const answer = await publisher.handleOffer({
      type: "offer",
      sdp: OFFER_WITH_AUDIO,
      sessionId: SESSION,
    });
    const audioLines = section(answer.sdp, "audio");
    expect(audioLines).toContain("a=sendonly");
    expect(audioLines).toContain("a=fmtp:111 stereo=1;sprop-stereo=1");
    const audioSsrc = Number(/^a=ssrc:(\d+) cname:serve-emu$/m.exec(audioLines.join("\n"))?.[1]);
    const videoSsrc = Number(/a=ssrc:(\d+)/.exec(section(answer.sdp, "video").join("\n"))![1]);
    expect(audioSsrc).toBeGreaterThan(0);
    expect(audioSsrc).not.toBe(videoSsrc);

    const pc = FakePeerConnection.instances[0]!;
    const audioTrack = pc.track("1");
    const packetizer = audioTrack.handler as FakeRtpPacketizer;
    expect(packetizer).toBeInstanceOf(FakeRtpPacketizer);
    expect(packetizer.config).toMatchObject({
      ssrc: audioSsrc,
      payloadType: 111,
      clockRate: 48_000,
    });
    expect(packetizer.chain).toHaveLength(1);

    // Capture starts when the audio track opens, not when the answer is sent.
    expect(source.subscribeCalls).toBe(0);
    audioTrack.open();
    expect(source.subscribeCalls).toBe(1);
    source.emit(Buffer.from([1]));
    source.emit(Buffer.from([2]));
    source.emit(Buffer.from([3]));
    const timestamps = audioTrack.sent.map((sent) => sent.timestamp!);
    expect(audioTrack.sent.map((sent) => sent.bytes)).toEqual([[1], [2], [3]]);
    expect([timestamps[1]! - timestamps[0]!, timestamps[2]! - timestamps[1]!]).toEqual([960, 960]);

    pc.track("0").open();
    expect(publisher.sendFrame(frame(true), null).accepted).toBe(true);
    expect(publisher.snapshot()).toMatchObject({
      audio: { listeners: 1 },
      detail: [{ audio: { mid: "1", subscribed: true, sentPackets: 3, droppedPackets: 0 } }],
    });
    publisher.close();
    expect(source.listeners.size).toBe(0);
    expect(source.closed).toBe(true);
  });

  test("each peer holds the source while it is open; the last close releases it", async () => {
    const source = new FakeAudioSource();
    const publisher = publisherWith(source);
    await publisher.handleOffer({ type: "offer", sdp: OFFER_WITH_AUDIO, sessionId: SESSION });
    await publisher.handleOffer({ type: "offer", sdp: OFFER_WITH_AUDIO, sessionId: SESSION_2 });
    const [first, second] = FakePeerConnection.instances;
    first!.track("1").open();
    second!.track("1").open();
    expect(source.listeners.size).toBe(2);
    publisher.closeSession(SESSION);
    expect(source.listeners.size).toBe(1);
    publisher.closeSession(SESSION_2);
    expect(source.listeners.size).toBe(0);
    expect(source.closed).toBe(false);
    publisher.close();
  });

  test("a failed audio track stops audio and keeps the video peer", async () => {
    const source = new FakeAudioSource();
    const publisher = publisherWith(source);
    await publisher.handleOffer({ type: "offer", sdp: OFFER_WITH_AUDIO, sessionId: SESSION });
    const pc = FakePeerConnection.instances[0]!;
    pc.track("1").open();
    pc.track("1").fireError("SRTP failure");
    expect(source.listeners.size).toBe(0);
    expect(pc.closed).toBe(false);
    pc.track("0").open();
    expect(publisher.sendFrame(frame(true), null).accepted).toBe(true);
    expect(publisher.snapshot().detail[0]).toMatchObject({
      lastError: "audio track: SRTP failure",
    });
    pc.track("1").fireClosed();
    expect(source.listeners.size).toBe(0);
    publisher.close();
  });

  test("counts audio packets that the track refuses", async () => {
    const source = new FakeAudioSource();
    const publisher = publisherWith(source);
    await publisher.handleOffer({ type: "offer", sdp: OFFER_WITH_AUDIO, sessionId: SESSION });
    const track = FakePeerConnection.instances[0]!.track("1");
    track.open();
    track.sendResult = false;
    source.emit(Buffer.from([1]));
    expect(publisher.snapshot().detail[0]).toMatchObject({
      audio: { sentPackets: 0, droppedPackets: 1 },
    });
    publisher.close();
  });

  test("rejects an offer whose session closed while the audio check ran", async () => {
    // A check that never settles: the rejection must not wait for it.
    const source = new FakeAudioSource(new Promise<boolean>(() => {}));
    const publisher = publisherWith(source);
    const pending = publisher.handleOffer({
      type: "offer",
      sdp: OFFER_WITH_AUDIO,
      sessionId: SESSION,
    });
    await Promise.resolve();
    expect(publisher.snapshot().signalingPending).toBe(true);
    publisher.closeSession(SESSION);
    // The check gets a signal, so a slow ffmpeg probe stops.
    expect(source.lastSignal?.aborted).toBe(true);
    await expect(settled(pending)).rejects.toMatchObject({ code: "webrtc_session_cancelled" });
    expect(FakePeerConnection.instances).toHaveLength(0);
    // The signaling lock is free at once, so the next session does not get webrtc_session_busy.
    expect(publisher.snapshot().signalingPending).toBe(false);
    const answer = await publisher.handleOffer({
      type: "offer",
      sdp: OFFER_VIDEO_ONLY,
      sessionId: SESSION_2,
    });
    expect(answer.type).toBe("answer");
    publisher.close();
  });

  // hub-client retries webrtc_stream_changed, and fails at once on webrtc_session_cancelled.
  test("creates no peer when the publisher closes while the audio check runs", async () => {
    const source = new FakeAudioSource(new Promise<boolean>(() => {}));
    const publisher = publisherWith(source);
    const pending = publisher.handleOffer({
      type: "offer",
      sdp: OFFER_WITH_AUDIO,
      sessionId: SESSION,
    });
    await Promise.resolve();
    publisher.close();
    expect(source.lastSignal?.aborted).toBe(true);
    await expect(settled(pending)).rejects.toMatchObject({
      status: 409,
      code: "webrtc_stream_changed",
    });
    expect(FakePeerConnection.instances).toHaveLength(0);
    expect(source.subscribeCalls).toBe(0);
    for (const sdp of [OFFER_WITH_AUDIO, OFFER_VIDEO_ONLY]) {
      await expect(
        publisher.handleOffer({ type: "offer", sdp, sessionId: SESSION_2 }),
      ).rejects.toMatchObject({ status: 409, code: "webrtc_stream_changed" });
    }
  });

  test("reports a stream change when the publisher closes while the peer answers", async () => {
    const source = new FakeAudioSource();
    const publisher = publisherWith(source);
    const pending = publisher.handleOffer({
      type: "offer",
      sdp: OFFER_WITH_AUDIO,
      sessionId: SESSION,
    });
    while (FakePeerConnection.instances.length === 0) await Promise.resolve();
    publisher.close();
    await expect(pending).rejects.toMatchObject({ status: 409, code: "webrtc_stream_changed" });
  });

  test("rejects an audio offer without usable H.264 before the audio check", async () => {
    const source = new FakeAudioSource();
    const publisher = publisherWith(source);
    await expect(
      publisher.handleOffer({
        type: "offer",
        sdp: OFFER_WITH_AUDIO.replace("packetization-mode=1", "packetization-mode=0"),
        sessionId: SESSION,
      }),
    ).rejects.toMatchObject({ status: 400, code: "unsupported_offer" });
    expect(source.availableCalls).toBe(0);
    publisher.close();
  });

  test("answers a sendrecv audio offer sendonly, with a=ssrc", async () => {
    const publisher = publisherWith(new FakeAudioSource());
    // node-datachannel answers a sendrecv m-line sendrecv.
    FakePeerConnection.answer = ANSWER_WITH_AUDIO.replace(
      /(a=mid:1\r\n)a=sendonly/,
      "$1a=sendrecv",
    );
    const answer = await publisher.handleOffer({
      type: "offer",
      sdp: OFFER_WITH_AUDIO.replace(/(a=mid:1\r\n)a=recvonly/, "$1a=sendrecv"),
      sessionId: SESSION,
    });
    const audioLines = section(answer.sdp, "audio");
    expect(audioLines).toContain("a=sendonly");
    expect(audioLines).not.toContain("a=sendrecv");
    expect(audioLines.some((line) => /^a=ssrc:\d+ cname:serve-emu$/.test(line))).toBe(true);
    publisher.close();
  });

  test("answers an audio m-line without Opus inactive, and does not run the check", async () => {
    const source = new FakeAudioSource();
    const publisher = publisherWith(source);
    const answer = await publisher.handleOffer({
      type: "offer",
      sdp: OFFER_WITH_AUDIO.replace("111 63 9", "9"),
      sessionId: SESSION,
    });
    expect(source.availableCalls).toBe(0);
    expect(section(answer.sdp, "audio")).toContain("a=inactive");
    publisher.close();
  });

  test("sends on the first Opus m-line and answers other audio m-lines inactive", async () => {
    const publisher = publisherWith(new FakeAudioSource());
    const secondAudio = AUDIO_OFFER.map((line) => line.replace("a=mid:1", "a=mid:2"));
    FakePeerConnection.answer = [
      ANSWER_WITH_AUDIO.replace("BUNDLE 0 1", "BUNDLE 0 1 2"),
      "m=audio 9 UDP/TLS/RTP/SAVPF 111",
      "a=mid:2",
      "a=sendonly",
    ].join("\r\n");
    const answer = await publisher.handleOffer({
      type: "offer",
      sdp: [OFFER_WITH_AUDIO.replace("BUNDLE 0 1", "BUNDLE 0 1 2"), ...secondAudio].join("\r\n"),
      sessionId: SESSION,
    });
    const lines = answer.sdp.split("\r\n");
    const second = lines.indexOf("a=mid:2");
    expect(lines.slice(second, second + 2)).toEqual(["a=mid:2", "a=inactive"]);
    expect(section(answer.sdp, "audio")).toContain("a=sendonly");
    expect(answer.sdp.match(/^a=ssrc:/gm)).toHaveLength(2);
    expect(answer.sdp).toContain("a=group:BUNDLE 0 1 2");
    expect(FakePeerConnection.instances[0]!.track("2").closed).toBe(true);
    publisher.close();
  });

  test("a track that throws on send stops audio and keeps video", async () => {
    const source = new FakeAudioSource();
    const publisher = publisherWith(source);
    await publisher.handleOffer({ type: "offer", sdp: OFFER_WITH_AUDIO, sessionId: SESSION });
    const pc = FakePeerConnection.instances[0]!;
    pc.track("1").open();
    pc.track("1").sendThrows = true;
    source.emit(Buffer.from([1]));
    expect(source.listeners.size).toBe(0);
    expect(publisher.snapshot().detail[0]).toMatchObject({
      lastError: "audio track: track send failed",
      audio: { subscribed: false },
    });
    pc.track("0").open();
    expect(publisher.sendFrame(frame(true), null).accepted).toBe(true);
    publisher.close();
  });
});

describe("createEmulatorAudioSource", () => {
  test("offers audio only for an emulator with a gRPC token whose ffmpeg has libopus", async () => {
    const canEncode = async () => true;
    const token = { port: 8554, token: "secret", avdName: null };
    const findEndpoint = () => token;
    const source = (serial: string, options = {}) =>
      createEmulatorAudioSource(serial, { canEncode, findEndpoint, ...options });
    expect(await source("emulator-5554").available()).toBe(true);
    expect(await source("R5CT1234567").available()).toBe(false);
    expect(await source("emulator-5554", { canEncode: async () => false }).available()).toBe(false);
    // Capture uses only a token endpoint, so audio without one would only ever be silence.
    for (const endpoint of [null, { ...token, token: null }]) {
      expect(await source("emulator-5554", { findEndpoint: () => endpoint }).available()).toBe(
        false,
      );
    }
  });
});

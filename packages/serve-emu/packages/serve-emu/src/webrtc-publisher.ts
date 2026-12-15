import { createRequire } from "node:module";
import type nodeDataChannel from "node-datachannel";
import type {
  H264RtpPacketizer,
  PeerConnection,
  RtcpNackResponder,
  RtcpSrReporter,
  RtpPacketizationConfig,
  RtpPacketizer,
  Track,
} from "node-datachannel";
import type { VideoFrame } from "./scrcpy.ts";
import type { StreamSettings, WebRtcIceServer } from "./stream-settings.ts";
import { WebRtcSignalingError, type WebRtcAnswer, type WebRtcOffer } from "./webrtc-signaling.ts";

type NodeDataChannel = typeof nodeDataChannel;
type MediaDirection = "sendrecv" | "sendonly" | "recvonly" | "inactive";

/** 20 ms Opus packets for one device, shared by every peer that accepted audio. */
export type WebRtcAudioSource = {
  /** Whether this source can send audio for its device now. Never rejects. */
  available(signal?: AbortSignal): Promise<boolean>;
  /** Starts the source with its first listener; the last unsubscribe stops it. */
  subscribe(listener: (packet: Buffer) => void): () => void;
  close(): void;
  snapshot(): unknown;
};

export type WebRtcPublisherOptions = {
  settings: Extract<StreamSettings, { transport: "webrtc" }>;
  onKeyframeRequest: (reason: string) => void;
  /** Device audio. Without it, or while it is unavailable, the answer turns audio off. */
  audio?: WebRtcAudioSource;
};

export type WebRtcFrameDelivery = {
  /** At least one peer accepted this frame into its native media track. */
  accepted: boolean;
  /** At least one live peer still needs a keyframe after this delivery. */
  awaitingKeyFrame: boolean;
};

export type WebRtcPublisherSessionStats = {
  sessionId: string;
  state: string;
  iceState: string;
  connected: boolean;
  /** H.264 frames accepted by the native media track. */
  submittedFrames: number;
  /** Frames rejected while waiting for a keyframe or by native backpressure. */
  publisherDroppedFrames: number;
  /** H.264 payload bytes accepted by the native media track; excludes RTP transport overhead. */
  payloadBytesSubmitted: number;
  localCandidateType: string | null;
  remoteCandidateType: string | null;
  localCandidateTransport: string | null;
  remoteCandidateTransport: string | null;
  path: "direct" | "relay" | "unknown";
};

type H264Media = { payloadType: number; mid: string };
type OpusMedia = { payloadType: number; mid: string };

const requireModule = createRequire(import.meta.url);
const RTP_CLOCK_RATE = 90_000;
/** Opus always uses a 48 kHz RTP clock (RFC 7587). */
const OPUS_RTP_CLOCK_RATE = 48_000;
/** Samples in one 20 ms Opus packet from the audio source. */
const OPUS_PACKET_SAMPLES = 960;
const ICE_GATHERING_TIMEOUT_MS = 3_000;
const CONNECTION_TIMEOUT_MS = 10_000;
const DISCONNECTED_GRACE_MS = 10_000;
const MAX_CANCELLED_SESSION_IDS = 64;

let loggerInitialized = false;

function randomSsrc(): number {
  return Math.floor(1 + Math.random() * 0x7ffffffe);
}

function icePathForCandidateTypes(
  local: string | null,
  remote: string | null,
): WebRtcPublisherSessionStats["path"] {
  if (local === null || remote === null) return "unknown";
  const types = [local.toLowerCase(), remote.toLowerCase()];
  if (types.includes("relay")) return "relay";
  const directTypes = new Set(["host", "srflx", "prflx"]);
  return types.every((type) => directTypes.has(type)) ? "direct" : "unknown";
}

function sdpEol(sdp: string): "\r\n" | "\n" {
  return sdp.includes("\r\n") ? "\r\n" : "\n";
}

function hasPacketizationMode1(fmtp: string): boolean {
  return /(?:^|;)\s*packetization-mode=1(?:\s*;|$)/i.test(fmtp);
}

// The browser (offerer) owns payload-type numbering. RTP we send must use an
// H.264 payload type from the offer, and libdatachannel's packetizer emits
// FU-A fragments, so packetization-mode=1 is mandatory.
export function selectH264Media(offerSdp: string): H264Media {
  let sessionDirection: MediaDirection = "sendrecv";
  let sawMediaSection = false;
  let section: {
    mid: string | null;
    direction: MediaDirection;
    offeredPayloadTypes: Set<string>;
    h264PayloadTypes: number[];
    fmtpByPayloadType: Map<number, string>;
  } | null = null;
  const candidates: H264Media[] = [];

  const finishSection = () => {
    if (!section?.mid || section.direction === "sendonly" || section.direction === "inactive")
      return;
    const compatiblePayloadTypes = section.h264PayloadTypes.filter((payloadType) =>
      hasPacketizationMode1(section!.fmtpByPayloadType.get(payloadType) ?? ""),
    );
    if (compatiblePayloadTypes.length === 0) return;

    const score = (payloadType: number): number => {
      const fmtp = section!.fmtpByPayloadType.get(payloadType) ?? "";
      const profile = /profile-level-id=([0-9a-f]{6})/i.exec(fmtp)?.[1]?.toLowerCase();
      if (profile?.startsWith("42e0")) return 2;
      if (profile?.startsWith("42")) return 1;
      return 0;
    };
    const payloadType = compatiblePayloadTypes.reduce((best, pt) =>
      score(pt) > score(best) ? pt : best,
    );
    candidates.push({ payloadType, mid: section.mid });
  };

  for (const line of offerSdp.split(/\r?\n/)) {
    if (line.startsWith("m=")) {
      finishSection();
      sawMediaSection = true;
      const parts = line.slice(2).trim().split(/\s+/);
      const port = parts[1]?.split("/", 1)[0];
      section =
        parts[0] === "video" && port !== "0"
          ? {
              mid: null,
              direction: sessionDirection,
              offeredPayloadTypes: new Set(parts.slice(3)),
              h264PayloadTypes: [],
              fmtpByPayloadType: new Map(),
            }
          : null;
      continue;
    }

    const directionLine = /^a=(sendrecv|sendonly|recvonly|inactive)$/.exec(line);
    if (!sawMediaSection && directionLine) {
      sessionDirection = directionLine[1] as MediaDirection;
    }
    if (!section) continue;

    const midLine = /^a=mid:(\S+)/.exec(line);
    if (midLine) section.mid = midLine[1]!;

    if (directionLine) section.direction = directionLine[1] as MediaDirection;

    const rtpmap = /^a=rtpmap:(\d+) H264\/90000/i.exec(line);
    if (rtpmap && section.offeredPayloadTypes.has(rtpmap[1]!)) {
      section.h264PayloadTypes.push(Number(rtpmap[1]));
    }

    const fmtp = /^a=fmtp:(\d+)\s+(.+)$/.exec(line);
    if (fmtp && section.offeredPayloadTypes.has(fmtp[1]!)) {
      section.fmtpByPayloadType.set(Number(fmtp[1]), fmtp[2]!.toLowerCase());
    }
  }
  finishSection();

  const selected = candidates[0];
  if (!selected) {
    throw new WebRtcSignalingError(
      "WebRTC offer does not include receivable H.264 packetization-mode=1 video",
      400,
      "unsupported_offer",
    );
  }
  return selected;
}

/**
 * The first audio m-line of the offer that the browser can receive Opus on, or null. The
 * browser owns payload-type numbering, so the RTP we send uses its Opus payload type.
 */
export function selectOpusMedia(offerSdp: string): OpusMedia | null {
  let sessionDirection: MediaDirection = "sendrecv";
  let sawMediaSection = false;
  let section: {
    mid: string | null;
    direction: MediaDirection;
    offeredPayloadTypes: Set<string>;
    opusPayloadType: number | null;
  } | null = null;
  let selected: OpusMedia | null = null;

  const finishSection = () => {
    if (selected || !section?.mid || section.opusPayloadType === null) return;
    if (section.direction === "sendonly" || section.direction === "inactive") return;
    selected = { payloadType: section.opusPayloadType, mid: section.mid };
  };

  for (const line of offerSdp.split(/\r?\n/)) {
    if (line.startsWith("m=")) {
      finishSection();
      sawMediaSection = true;
      const parts = line.slice(2).trim().split(/\s+/);
      const port = parts[1]?.split("/", 1)[0];
      section =
        parts[0] === "audio" && port !== "0"
          ? {
              mid: null,
              direction: sessionDirection,
              offeredPayloadTypes: new Set(parts.slice(3)),
              opusPayloadType: null,
            }
          : null;
      continue;
    }
    const directionLine = /^a=(sendrecv|sendonly|recvonly|inactive)$/.exec(line);
    if (!sawMediaSection && directionLine) sessionDirection = directionLine[1] as MediaDirection;
    if (!section) continue;
    const midLine = /^a=mid:(\S+)/.exec(line);
    if (midLine) section.mid = midLine[1]!;
    if (directionLine) section.direction = directionLine[1] as MediaDirection;
    const rtpmap = /^a=rtpmap:(\d+) opus\/48000\/2$/i.exec(line);
    if (rtpmap && section.opusPayloadType === null && section.offeredPayloadTypes.has(rtpmap[1]!)) {
      section.opusPayloadType = Number(rtpmap[1]);
    }
  }
  finishSection();
  return selected;
}

/**
 * Sets the direction of every audio section of an answer: `sendonly` for `keepMid`, the one that
 * carries audio, and `inactive` for the others. node-datachannel answers each offered audio
 * m-line `sendonly` even when no track sends on it (a browser would wait for audio that never
 * comes), and answers a `sendrecv` offer `sendrecv` (serve-emu receives no audio). It also echoes
 * the offer's `a=msid` for a `sendrecv` offer; that line goes, so every answer has no audio msid,
 * as for video.
 */
export function setAudioDirections(sdp: string, keepMid: string | null = null): string {
  const eol = sdpEol(sdp);
  const lines = sdp.split(/\r?\n/);
  const output: string[] = [];
  let inAudio = false;
  let sectionLines: string[] = [];
  const flush = () => {
    if (inAudio) {
      sectionLines = sectionLines.filter((line) => !line.startsWith("a=msid:"));
      const mid = sectionLines.map((line) => /^a=mid:(\S+)/.exec(line)?.[1]).find(Boolean);
      const direction = mid !== undefined && mid === keepMid ? "a=sendonly" : "a=inactive";
      const directionIndex = sectionLines.findIndex((line) =>
        /^a=(sendrecv|sendonly|recvonly|inactive)$/.test(line),
      );
      if (directionIndex >= 0) sectionLines[directionIndex] = direction;
      else {
        // After a=mid:, or else after the m= line and its i=, c=, b= and k= lines (RFC 8866
        // order), never after a trailing empty line.
        const midIndex = sectionLines.findIndex((line) => line.startsWith("a=mid:"));
        let index = 1;
        while (index < sectionLines.length && /^[icbk]=/.test(sectionLines[index]!)) index++;
        sectionLines.splice(midIndex >= 0 ? midIndex + 1 : index, 0, direction);
      }
    }
    output.push(...sectionLines);
    sectionLines = [];
  };
  for (const line of lines) {
    if (line.startsWith("m=")) {
      flush();
      inAudio = line.startsWith("m=audio ");
    }
    sectionLines.push(line);
  }
  flush();
  return output.join(eol);
}

function sectionForMid(
  lines: string[],
  mid: string,
): { start: number; end: number; midIndex: number } | null {
  let sectionStart = -1;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (line.startsWith("m=")) sectionStart = index;
    if (line === `a=mid:${mid}` && sectionStart !== -1) {
      let sectionEnd = lines.length;
      for (let scan = index + 1; scan < lines.length; scan++) {
        if (lines[scan]!.startsWith("m=")) {
          sectionEnd = scan;
          break;
        }
      }
      return { start: sectionStart, end: sectionEnd, midIndex: index };
    }
  }
  return null;
}

/**
 * Sets `stereo=1;sprop-stereo=1` on the Opus fmtp of the audio m-line that serve-emu sends on.
 * node-datachannel copies the offer's fmtp into the answer, and Chrome offers no `stereo=1`.
 */
export function setOpusStereo(sdp: string, mid: string, payloadType: number): string {
  // @ref-pending LLP 0032#negotiation — stereo from capture to playback
  const eol = sdpEol(sdp);
  const lines = sdp.split(/\r?\n/);
  const section = sectionForMid(lines, mid);
  if (!section) return sdp;
  const prefix = `a=fmtp:${payloadType} `;
  // One line with each parameter once (RFC 7587): a later stereo=0 would win in libwebrtc.
  const found: number[] = [];
  for (let at = section.start; at < section.end; at++) {
    if (lines[at]!.startsWith(prefix)) found.push(at);
  }
  const params = found
    .flatMap((at) => lines[at]!.slice(prefix.length).split(";"))
    .map((param) => param.trim())
    .filter(Boolean);
  const isStereo = (param: string) => /^(sprop-)?stereo=/i.test(param);
  const stereoAt = params.findIndex((param) => /^stereo=/i.test(param));
  const kept = params
    .map((param, at) => (at === stereoAt ? "stereo=1" : param))
    .filter((param, at) => at === stereoAt || !isStereo(param));
  if (stereoAt < 0) kept.push("stereo=1");
  const fmtp = `${prefix}${[...kept, "sprop-stereo=1"].join(";")}`;
  for (const at of found.slice(1).reverse()) lines.splice(at, 1);
  const index = found[0] ?? -1;
  if (index >= 0) lines[index] = fmtp;
  else {
    const rtpmap = lines.findIndex(
      (line, at) =>
        at >= section.start && at < section.end && line.startsWith(`a=rtpmap:${payloadType} `),
    );
    let end = section.end; // Before the empty string after a final line break.
    while (end > section.start + 1 && lines[end - 1] === "") end--;
    lines.splice(rtpmap >= 0 ? rtpmap + 1 : end, 0, fmtp);
  }
  return lines.join(eol);
}

export function injectVideoSsrc(sdp: string, mid: string, ssrc: number): string {
  return injectSsrc(sdp, mid, ssrc, "video");
}

export function injectSsrc(sdp: string, mid: string, ssrc: number, kind: string): string {
  const eol = sdpEol(sdp);
  const lines = sdp.split(/\r?\n/);
  const section = sectionForMid(lines, mid);
  if (!section) {
    throw new Error(`WebRTC answer does not include the selected ${kind} mid "${mid}"`);
  }
  const ssrcPrefix = `a=ssrc:${ssrc} `;
  if (lines.slice(section.start, section.end).some((line) => line.startsWith(ssrcPrefix)))
    return sdp;
  lines.splice(section.midIndex + 1, 0, `a=ssrc:${ssrc} cname:serve-emu`);
  return lines.join(eol);
}

function iceUrlsForNodeDataChannel(servers: WebRtcIceServer[]): string[] {
  const urls: string[] = [];
  for (const server of servers) {
    for (const url of server.urls) {
      if (/^turns?:/i.test(url) && server.username && server.credential && !url.includes("@")) {
        const schemeMatch = /^(turns?:)/i.exec(url);
        if (!schemeMatch) {
          urls.push(url);
          continue;
        }
        const scheme = schemeMatch[1]!;
        const rest = url.slice(scheme.length);
        urls.push(
          `${scheme}${encodeURIComponent(server.username)}:${encodeURIComponent(server.credential)}@${rest}`,
        );
      } else {
        urls.push(url);
      }
    }
  }
  return urls;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Asks the source, and answers `false` as soon as `signal` aborts: a source that ignores the
 * signal must not hold the signaling lock after its session or the publisher closed.
 */
async function audioAvailable(source: WebRtcAudioSource, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  let onAbort!: () => void;
  const aborted = new Promise<boolean>((resolve) => {
    onAbort = () => resolve(false);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([source.available(signal).catch(() => false), aborted]);
  } catch {
    return false;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** A closed publisher belongs to a stream that ended; hub-client retries this code. */
function publisherClosedError(): WebRtcSignalingError {
  return new WebRtcSignalingError(
    "The stream changed while WebRTC was starting.",
    409,
    "webrtc_stream_changed",
  );
}

export async function createWebRtcPublisher(
  options: WebRtcPublisherOptions,
): Promise<WebRtcPublisher> {
  // Keep loading lazy: only WebRTC needs the platform-specific native package.
  const ndc = requireModule("node-datachannel") as NodeDataChannel;
  if (!loggerInitialized) {
    loggerInitialized = true;
    ndc.initLogger("Warning", (_level, message) => console.warn(message));
  }
  return new WebRtcPublisher(ndc, options);
}

export class WebRtcPublisher {
  private nextPeerId = 1;
  private readonly peers = new Map<string, WebRtcPeer>();
  private readonly cancelledSessionIds = new Set<string>();
  private readonly cancelledSessionIdOrder: string[] = [];
  private pendingSessionId: string | null = null;
  /** Aborts the pending offer's audio check when its session or the publisher closes. */
  private pendingAudioCheck: AbortController | null = null;
  private closed = false;

  constructor(
    private readonly ndc: NodeDataChannel,
    private readonly options: WebRtcPublisherOptions,
  ) {}

  get activePeerCount(): number {
    let count = 0;
    for (const peer of this.peers.values()) {
      if (peer.connected) count++;
    }
    return count;
  }

  async handleOffer(offer: WebRtcOffer): Promise<WebRtcAnswer> {
    if (this.closed) throw publisherClosedError();
    if (this.cancelledSessionIds.has(offer.sessionId)) {
      throw new WebRtcSignalingError(
        "WebRTC session was cancelled",
        409,
        "webrtc_session_cancelled",
      );
    }
    if (this.pendingSessionId) {
      throw new WebRtcSignalingError(
        "WebRTC signaling already in progress",
        409,
        "webrtc_session_busy",
      );
    }
    this.pendingSessionId = offer.sessionId;

    let peer: WebRtcPeer | null = null;
    try {
      if (this.peers.has(offer.sessionId)) {
        throw new WebRtcSignalingError(
          "WebRTC session ID is already active",
          409,
          "webrtc_session_active",
        );
      }

      // @ref-pending LLP 0032#negotiation — send audio only when the offer asks and the device can
      const audioMedia = selectOpusMedia(offer.sdp);
      const audioSource = this.options.audio;
      let sendAudio = false;
      if (audioMedia !== null && audioSource !== undefined) {
        // Reject an offer without usable H.264 before the audio check can start ffmpeg.
        selectH264Media(offer.sdp);
        const check = new AbortController();
        this.pendingAudioCheck = check;
        try {
          sendAudio = await audioAvailable(audioSource, check.signal);
        } finally {
          if (this.pendingAudioCheck === check) this.pendingAudioCheck = null;
        }
      }
      // close() during the check: do not create a peer that nothing would close.
      if (this.closed) throw publisherClosedError();
      if (this.cancelledSessionIds.has(offer.sessionId)) {
        throw new WebRtcSignalingError(
          "WebRTC session was cancelled",
          409,
          "webrtc_session_cancelled",
        );
      }
      peer = new WebRtcPeer({
        id: this.nextPeerId++,
        sessionId: offer.sessionId,
        ndc: this.ndc,
        settings: this.options.settings,
        onKeyframeRequest: this.options.onKeyframeRequest,
        audio: sendAudio ? { media: audioMedia!, source: audioSource! } : null,
        onClose: (closedPeer) => {
          if (this.peers.get(closedPeer.sessionId) === closedPeer)
            this.peers.delete(closedPeer.sessionId);
        },
      });
      this.peers.set(offer.sessionId, peer);
      const answer = await peer.answer(offer);
      if (this.closed) throw publisherClosedError();
      if (peer.closed) throw new Error("WebRTC peer closed before answer was created");
      this.options.onKeyframeRequest("WebRTC peer opened");
      return answer;
    } catch (err) {
      peer?.close();
      // A peer closed by close() can also fail its answer (a timeout): report the closed stream.
      throw this.closed ? publisherClosedError() : err;
    } finally {
      if (this.pendingSessionId === offer.sessionId) this.pendingSessionId = null;
    }
  }

  closeSession(sessionId: string): void {
    this.rememberCancelledSession(sessionId);
    if (sessionId === this.pendingSessionId) this.pendingAudioCheck?.abort();
    this.peers.get(sessionId)?.close();
  }

  sendFrame(frame: VideoFrame, config: Buffer | null): WebRtcFrameDelivery {
    if (this.peers.size === 0) {
      return { accepted: false, awaitingKeyFrame: false };
    }
    const payload = frame.isKey && config ? Buffer.concat([config, frame.data]) : frame.data;
    let accepted = false;
    for (const peer of this.peers.values()) {
      if (peer.sendFrame(payload, frame.isKey)) accepted = true;
    }
    return {
      accepted,
      awaitingKeyFrame: Array.from(this.peers.values()).some((peer) => peer.needsKeyFrame),
    };
  }

  resetVideoSource(): void {
    for (const peer of this.peers.values()) peer.resetVideoSource();
  }

  statsForSession(sessionId: string): WebRtcPublisherSessionStats | null {
    return this.peers.get(sessionId)?.statsSnapshot() ?? null;
  }

  snapshot() {
    return {
      peers: this.peers.size,
      activePeers: this.activePeerCount,
      signalingPending: this.pendingSessionId !== null,
      detail: Array.from(this.peers.values(), (peer) => peer.snapshot()),
      ...(this.options.audio ? { audio: this.options.audio.snapshot() } : {}),
    };
  }

  close(): void {
    this.closed = true;
    this.pendingAudioCheck?.abort();
    for (const peer of this.peers.values()) peer.close();
    this.peers.clear();
    this.options.audio?.close();
    this.cancelledSessionIds.clear();
    this.cancelledSessionIdOrder.length = 0;
    this.pendingSessionId = null;
  }

  private rememberCancelledSession(sessionId: string): void {
    if (this.cancelledSessionIds.has(sessionId)) return;
    this.cancelledSessionIds.add(sessionId);
    this.cancelledSessionIdOrder.push(sessionId);
    if (this.cancelledSessionIdOrder.length <= MAX_CANCELLED_SESSION_IDS) return;
    const oldest = this.cancelledSessionIdOrder.shift();
    if (oldest) this.cancelledSessionIds.delete(oldest);
  }
}

class WebRtcPeer {
  readonly id: number;
  readonly sessionId: string;
  readonly pc: PeerConnection;
  closed = false;
  private isConnected = false;
  private wasConnected = false;
  private track: Track | null = null;
  private rtpConfig: RtpPacketizationConfig | null = null;
  private packetizer: H264RtpPacketizer | null = null;
  private nackResponder: RtcpNackResponder | null = null;
  private srReporter: RtcpSrReporter | null = null;
  private trackOpen = false;
  private awaitingKeyFrame = true;
  private sentFrames = 0;
  private droppedFrames = 0;
  private payloadBytesSent = 0;
  private lastFrameMs = 0;
  private lastState = "new";
  private lastIceState = "new";
  private lastError: string | null = null;
  private readonly createdMs = performance.now();
  private lastRtpTicks = 0;
  private selectedMid: string | null = null;
  private audioTrack: Track | null = null;
  private audioRtpConfig: RtpPacketizationConfig | null = null;
  private audioPacketizer: RtpPacketizer | null = null;
  private audioSrReporter: RtcpSrReporter | null = null;
  private audioSsrc = 0;
  private audioRtpTicks: number | null = null;
  private unsubscribeAudio: (() => void) | null = null;
  private audioSentPackets = 0;
  private audioDroppedPackets = 0;
  private connectionTimer: ReturnType<typeof setTimeout> | null = null;
  private disconnectedTimer: ReturnType<typeof setTimeout> | null = null;

  get connected(): boolean {
    return !this.closed && this.isConnected;
  }

  get needsKeyFrame(): boolean {
    return !this.closed && this.awaitingKeyFrame;
  }

  constructor(
    private readonly params: {
      id: number;
      sessionId: string;
      ndc: NodeDataChannel;
      settings: Extract<StreamSettings, { transport: "webrtc" }>;
      onKeyframeRequest: (reason: string) => void;
      onClose: (peer: WebRtcPeer) => void;
      /** The audio m-line to send on and its source; null answers every audio m-line inactive. */
      audio?: { media: OpusMedia; source: WebRtcAudioSource } | null;
    },
  ) {
    this.id = params.id;
    this.sessionId = params.sessionId;
    // The browser is always the offerer. Local auto-negotiation can otherwise
    // wedge the peer in have-local-offer before the browser offer is applied.
    this.pc = new params.ndc.PeerConnection(`serve-emu-${params.id}`, {
      iceServers: iceUrlsForNodeDataChannel(params.settings.iceServers),
      iceTransportPolicy: params.settings.iceTransportPolicy,
      forceMediaTransport: true,
      disableAutoNegotiation: true,
    });

    this.pc.onTrack((track) => this.attachTrack(track));
    this.pc.onStateChange((state) => {
      this.lastState = state;
      if (state === "failed" || state === "closed") {
        this.close();
      } else {
        this.reconcileConnectivity();
      }
    });
    this.pc.onIceStateChange((state) => {
      this.lastIceState = state;
      if (state === "failed" || state === "closed") {
        this.close();
      } else {
        this.reconcileConnectivity();
      }
    });
  }

  async answer(offer: WebRtcOffer): Promise<WebRtcAnswer> {
    const { payloadType, mid } = selectH264Media(offer.sdp);
    this.selectedMid = mid;
    const ssrc = randomSsrc();
    this.rtpConfig = new this.params.ndc.RtpPacketizationConfig(
      ssrc,
      "serve-emu",
      payloadType,
      RTP_CLOCK_RATE,
    );
    const packetizer = new this.params.ndc.H264RtpPacketizer("StartSequence", this.rtpConfig);
    const srReporter = new this.params.ndc.RtcpSrReporter(this.rtpConfig);
    const nackResponder = new this.params.ndc.RtcpNackResponder();
    packetizer.addToChain(srReporter);
    srReporter.addToChain(nackResponder);
    this.packetizer = packetizer;
    this.srReporter = srReporter;
    this.nackResponder = nackResponder;
    const audio = this.params.audio;
    if (audio) {
      this.audioSsrc = randomSsrc();
      while (this.audioSsrc === ssrc) this.audioSsrc = randomSsrc();
      this.audioRtpConfig = new this.params.ndc.RtpPacketizationConfig(
        this.audioSsrc,
        "serve-emu",
        audio.media.payloadType,
        OPUS_RTP_CLOCK_RATE,
      );
      // One Opus packet fits one RTP packet, so the generic packetizer only adds the header.
      this.audioPacketizer = new this.params.ndc.RtpPacketizer(this.audioRtpConfig);
      this.audioSrReporter = new this.params.ndc.RtcpSrReporter(this.audioRtpConfig);
      this.audioPacketizer.addToChain(this.audioSrReporter);
    }
    // setRemoteDescription reciprocates the offer's recvonly video m-line and
    // emits the SendOnly track we publish on via onTrack.
    try {
      this.pc.setRemoteDescription(offer.sdp, "offer");
    } catch {
      throw new WebRtcSignalingError("Invalid WebRTC offer SDP", 400, "invalid_offer");
    }
    const localDescription = await this.createLocalAnswer();
    await this.waitForIceGathering();
    const finalDescription = this.pc.localDescription() ?? localDescription;
    if (!finalDescription?.sdp) throw new Error("WebRTC answer was not created");
    this.armConnectionDeadline();
    // libdatachannel omits a=ssrc for the reciprocated track; browsers then
    // silently discard RTP packets because they cannot route the SSRC.
    let sdp = injectVideoSsrc(finalDescription.sdp, mid, ssrc);
    if (/^m=audio /m.test(sdp)) {
      const audioMid = audio ? audio.media.mid : null;
      sdp = setAudioDirections(sdp, audioMid);
      if (audio) {
        sdp = injectSsrc(sdp, audio.media.mid, this.audioSsrc, "audio");
        sdp = setOpusStereo(sdp, audio.media.mid, audio.media.payloadType);
      }
    }
    return { type: finalDescription.type, sdp };
  }

  private attachTrack(track: Track): void {
    if (this.closed) {
      try {
        track.close();
      } catch {}
      return;
    }
    let trackMid: string;
    try {
      trackMid = track.mid();
    } catch (err) {
      this.lastError = errorMessage(err);
      try {
        track.close();
      } catch {}
      return;
    }
    if (this.params.audio && trackMid === this.params.audio.media.mid && !this.audioTrack) {
      this.attachAudioTrack(track);
      return;
    }
    if (this.selectedMid && trackMid !== this.selectedMid) {
      try {
        track.close();
      } catch {}
      return;
    }
    if (this.track) {
      try {
        track.close();
      } catch {}
      return;
    }
    this.track = track;
    if (this.packetizer) track.setMediaHandler(this.packetizer);
    track.onOpen(() => {
      this.trackOpen = true;
      this.awaitingKeyFrame = true;
      this.params.onKeyframeRequest("WebRTC track opened");
    });
    track.onClosed(() => this.close());
    track.onError((err) => {
      this.lastError = err;
      this.close();
    });
  }

  private attachAudioTrack(track: Track): void {
    this.audioTrack = track;
    if (this.audioPacketizer) track.setMediaHandler(this.audioPacketizer);
    // @ref-pending LLP 0032#capture-lifetime — each peer that accepted audio holds the capture open
    track.onOpen(() => {
      if (this.closed || this.unsubscribeAudio || !this.params.audio) return;
      this.unsubscribeAudio = this.params.audio.source.subscribe((packet) =>
        this.sendAudioPacket(packet),
      );
    });
    // Audio is optional: a failed audio track stops audio, and video continues.
    track.onClosed(() => this.stopAudio());
    track.onError((err) => {
      this.lastError = `audio track: ${err}`;
      this.stopAudio();
    });
  }

  private sendAudioPacket(packet: Buffer): void {
    const track = this.audioTrack;
    const config = this.audioRtpConfig;
    if (this.closed || !track || !config || !track.isOpen()) return;
    // Start at the peer's elapsed time on the same clock origin as video, then count samples,
    // so RTP time follows the audio and RTCP sender reports stay close for both tracks.
    if (this.audioRtpTicks === null) {
      this.audioRtpTicks = Math.round((performance.now() - this.createdMs) * 48);
    } else {
      this.audioRtpTicks += OPUS_PACKET_SAMPLES;
    }
    config.timestamp = this.audioRtpTicks >>> 0;
    try {
      if (track.sendMessageBinary(packet)) this.audioSentPackets++;
      else this.audioDroppedPackets++;
    } catch (err) {
      this.lastError = `audio track: ${errorMessage(err)}`;
      this.stopAudio();
    }
  }

  private stopAudio(): void {
    const unsubscribe = this.unsubscribeAudio;
    this.unsubscribeAudio = null;
    unsubscribe?.();
  }

  sendFrame(payload: Buffer, isKeyFrame: boolean): boolean {
    const track = this.track;
    if (this.closed || !track || !this.rtpConfig || !this.trackOpen || !track.isOpen()) {
      return false;
    }
    if (this.awaitingKeyFrame) {
      if (!isKeyFrame) {
        this.droppedFrames++;
        return false;
      }
      this.awaitingKeyFrame = false;
    }

    const elapsedMs = performance.now() - this.createdMs;
    this.lastRtpTicks = Math.max(this.lastRtpTicks + 1, Math.round(elapsedMs * 90));
    this.rtpConfig.timestamp = this.lastRtpTicks >>> 0;

    try {
      if (track.sendMessageBinary(payload)) {
        this.sentFrames++;
        this.payloadBytesSent += payload.byteLength;
        this.lastFrameMs = Date.now();
        return true;
      } else {
        this.droppedFrames++;
        this.awaitingKeyFrame = true;
        this.params.onKeyframeRequest("WebRTC peer backpressure");
        return false;
      }
    } catch (err) {
      this.lastError = errorMessage(err);
      this.close();
      return false;
    }
  }

  resetVideoSource(): void {
    this.awaitingKeyFrame = true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.connectionTimer) clearTimeout(this.connectionTimer);
    if (this.disconnectedTimer) clearTimeout(this.disconnectedTimer);
    this.isConnected = false;
    this.connectionTimer = null;
    this.disconnectedTimer = null;
    this.stopAudio();
    try {
      this.track?.close();
    } catch {}
    try {
      this.audioTrack?.close();
    } catch {}
    try {
      this.pc.close();
    } catch {}
    this.params.onClose(this);
  }

  snapshot() {
    return {
      id: this.id,
      sessionId: this.sessionId,
      state: this.lastState,
      iceState: this.lastIceState,
      connected: this.connected,
      trackOpen: this.trackOpen,
      sentFrames: this.sentFrames,
      droppedFrames: this.droppedFrames,
      awaitingKeyFrame: this.awaitingKeyFrame,
      lastFrameAt: this.lastFrameMs > 0 ? new Date(this.lastFrameMs).toISOString() : null,
      lastError: this.lastError,
      audio: this.params.audio
        ? {
            mid: this.params.audio.media.mid,
            subscribed: this.unsubscribeAudio !== null,
            sentPackets: this.audioSentPackets,
            droppedPackets: this.audioDroppedPackets,
          }
        : null,
    };
  }

  statsSnapshot(): WebRtcPublisherSessionStats {
    let selectedPair: ReturnType<PeerConnection["getSelectedCandidatePair"]> = null;
    try {
      selectedPair = this.pc.getSelectedCandidatePair();
    } catch {}
    const localCandidateType = selectedPair?.local.type ?? null;
    const remoteCandidateType = selectedPair?.remote.type ?? null;
    const path = icePathForCandidateTypes(localCandidateType, remoteCandidateType);
    return {
      sessionId: this.sessionId,
      state: this.lastState,
      iceState: this.lastIceState,
      connected: this.connected,
      submittedFrames: this.sentFrames,
      publisherDroppedFrames: this.droppedFrames,
      payloadBytesSubmitted: this.payloadBytesSent,
      localCandidateType,
      remoteCandidateType,
      localCandidateTransport: selectedPair?.local.transportType ?? null,
      remoteCandidateTransport: selectedPair?.remote.transportType ?? null,
      path,
    };
  }

  private reconcileConnectivity(): void {
    const connected =
      this.lastState === "connected" &&
      (this.lastIceState === "connected" || this.lastIceState === "completed");
    this.isConnected = connected;
    if (connected) {
      this.wasConnected = true;
      if (this.connectionTimer) clearTimeout(this.connectionTimer);
      this.connectionTimer = null;
      this.clearDisconnectedDeadline();
    } else if (this.wasConnected) {
      this.armDisconnectedDeadline();
    }
  }

  private armConnectionDeadline(): void {
    if (this.closed || this.isConnected || this.connectionTimer) return;
    this.connectionTimer = setTimeout(() => {
      this.connectionTimer = null;
      if (this.closed || this.isConnected) return;
      this.lastError = "WebRTC peer did not connect before deadline";
      this.close();
    }, CONNECTION_TIMEOUT_MS);
    this.connectionTimer.unref?.();
  }

  private armDisconnectedDeadline(): void {
    if (this.closed || this.disconnectedTimer) return;
    this.disconnectedTimer = setTimeout(() => {
      this.disconnectedTimer = null;
      if (this.closed || this.isConnected) return;
      this.lastError = "WebRTC peer remained disconnected";
      this.close();
    }, DISCONNECTED_GRACE_MS);
    this.disconnectedTimer.unref?.();
  }

  private clearDisconnectedDeadline(): void {
    if (this.disconnectedTimer) clearTimeout(this.disconnectedTimer);
    this.disconnectedTimer = null;
  }

  private createLocalAnswer(): Promise<{ type: string; sdp: string }> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error("Timed out creating WebRTC answer"));
      }, ICE_GATHERING_TIMEOUT_MS);
      this.pc.onLocalDescription((sdp, type) => {
        clearTimeout(timeout);
        resolve({ type, sdp });
      });
      this.pc.setLocalDescription("answer");
    });
  }

  private waitForIceGathering(): Promise<void> {
    return new Promise((resolve) => {
      if (this.pc.gatheringState() === "complete") {
        resolve();
        return;
      }
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const timeout = setTimeout(finish, ICE_GATHERING_TIMEOUT_MS);
      this.pc.onGatheringStateChange((state) => {
        if (state !== "complete") return;
        clearTimeout(timeout);
        finish();
      });
    });
  }
}

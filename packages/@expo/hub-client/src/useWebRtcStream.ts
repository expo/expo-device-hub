import { raiseH264OfferLevel } from "./webrtc-sdp-level";
import { answerAcceptsAudio } from "./webrtc-audio";
import { startPlaybackStallWatchdog, type PlaybackStallWatchdog } from "./playback-stall-watchdog";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { readStatsBeforeDeadline } from "./bounded-webrtc-stats";

import {
  type WebRtcCodec,
  type WebRtcStreamFailure,
  webRtcFailureDisposition,
} from "./webrtc-fallback";
import {
  closeWebRtcSession,
  postWebRtcOffer,
  WebRtcSignalingBusyError,
  WebRtcSignalingTimeoutError,
} from "./webrtc-negotiation";
import { type SessionFetch } from "./session-token";
import {
  requestWebRtcServerStats,
  useWebRtcStreamStats,
  type SubscribeClientStats,
  type WebRtcStatsConnection,
} from "./stream-stats";

export type WebRtcIceServer = {
  urls: string[];
  username?: string;
  credential?: string;
};

const DEFAULT_ICE_SERVERS: WebRtcIceServer[] = [
  { urls: ["stun:stun.l.google.com:19302"] },
  { urls: ["stun:stun1.l.google.com:19302"] },
];
const ICE_GATHERING_TIMEOUT_MS = 3_000;
const SIGNALING_REQUEST_TIMEOUT_MS = 20_000;
const FIRST_FRAME_TIMEOUT_MS = 4_000;
const BUSY_RETRY_INTERVAL_MS = 500;
const BUSY_RETRY_COUNT = 30;
const TRANSPORT_RETRY_BASE_MS = 500;
const TRANSPORT_RETRY_MAX_MS = 5_000;
const DISCONNECTED_GRACE_MS = 10_000;

export type WebRtcVideoCodecCapability = {
  mimeType: string;
  sdpFmtpLine?: string;
};

/** Keep serve-emu's packetization-mode=1 H.264 formats ahead of incompatible formats. */
export function preferredVideoCodecs<Capability extends WebRtcVideoCodecCapability>(
  codecs: readonly Capability[],
  codec: WebRtcCodec,
): Capability[] {
  const preferredMimeType =
    codec === "h264" ? "video/h264" : codec === "vp9" ? "video/vp9" : "video/vp8";
  if (codec !== "h264") {
    return [
      ...codecs.filter((candidate) => candidate.mimeType.toLowerCase() === preferredMimeType),
      ...codecs.filter((candidate) => candidate.mimeType.toLowerCase() !== preferredMimeType),
    ];
  }

  const isH264 = (candidate: Capability) => candidate.mimeType.toLowerCase() === preferredMimeType;
  const hasPacketizationMode1 = (candidate: Capability) =>
    /(?:^|;)\s*packetization-mode=1(?:\s*;|$)/i.test(candidate.sdpFmtpLine ?? "");
  return [
    ...codecs.filter((candidate) => isH264(candidate) && hasPacketizationMode1(candidate)),
    ...codecs.filter((candidate) => isH264(candidate) && !hasPacketizationMode1(candidate)),
    ...codecs.filter((candidate) => !isH264(candidate)),
  ];
}

export function buildWebRtcOfferPayload({
  description,
  sessionId,
  codec,
  iceServers,
  sendIceServersInOffer = true,
  raiseH264Level = false,
}: {
  description: RTCSessionDescriptionInit;
  sessionId: string;
  codec: WebRtcCodec;
  iceServers: WebRtcIceServer[];
  sendIceServersInOffer?: boolean;
  raiseH264Level?: boolean;
}): Record<string, unknown> {
  return {
    type: description.type,
    sdp:
      raiseH264Level && codec === "h264" && description.sdp
        ? raiseH264OfferLevel(description.sdp)
        : description.sdp,
    sessionId,
    codec,
    ...(sendIceServersInOffer ? { iceServers } : {}),
  };
}

export function isRetryableWebRtcOfferStatus(status: number, transportLocked = false): boolean {
  return (
    (transportLocked && status === 404) ||
    status === 408 ||
    status === 425 ||
    status === 429 ||
    status >= 500
  );
}

export function shouldFallbackCodecAfterFirstFrameTimeout(
  allowCodecFallback: boolean,
  connectionState: RTCPeerConnectionState,
): boolean {
  return (
    allowCodecFallback &&
    webRtcFailureDisposition("first-frame-timeout", connectionState) === "codec"
  );
}

/** Whether any inbound video frame has arrived yet (serve-sim #161). */
export async function videoRtpArriving(pc: RTCPeerConnection | null): Promise<boolean> {
  if (!pc) return false;
  try {
    let arriving = false;
    (await readStatsBeforeDeadline(pc))?.forEach((entry) => {
      if (entry.type !== "inbound-rtp") return;
      const video = entry as RTCInboundRtpStreamStats & {
        framesReceived?: number;
        mediaType?: string;
      };
      if (video.kind !== "video" && video.mediaType !== "video") return;
      if ((video.framesReceived ?? 0) > 0) arriving = true;
    });
    return arriving;
  } catch {
    return false;
  }
}

function createSessionId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Negotiate and maintain a recv-only serve-sim / serve-emu WebRTC stream. */
export function useWebRtcStream({
  offerUrl,
  closeUrl,
  closeBeaconUrl = closeUrl,
  statsUrl = "",
  enabled,
  codec,
  iceServers,
  iceTransportPolicy = "all",
  sendIceServersInOffer = true,
  allowCodecFallback = true,
  expectContinuousFrames = true,
  judgeStalls = true,
  onKeyframeNeeded,
  onBeforeDisconnect,
  fetchImpl = fetch,
  transportLocked = false,
  raiseH264Level = false,
}: {
  offerUrl: string;
  closeUrl: string;
  /** `closeUrl` for `navigator.sendBeacon` on unload, which cannot set a header. */
  closeBeaconUrl?: string;
  /** Device-scoped WebRTC sender statistics endpoint. */
  statsUrl?: string;
  enabled: boolean;
  codec: WebRtcCodec;
  iceServers?: WebRtcIceServer[];
  iceTransportPolicy?: RTCIceTransportPolicy;
  sendIceServersInOffer?: boolean;
  allowCodecFallback?: boolean;
  /** False for sources that emit frames only when the display changes. */
  expectContinuousFrames?: boolean;
  /**
   * Whether a missing first frame or a stall counts as a codec or transport
   * failure. An iPhone Duo's inactive panel passes false: iOS keeps it silent
   * until a handoff, which must not downgrade the panel that is playing. The
   * deadline arms once this turns true (serve-sim's `judgeStalls`).
   */
  judgeStalls?: boolean;
  onKeyframeNeeded?: () => void;
  /** Preserve the displayed frame before a retry or cleanup closes its peer. */
  onBeforeDisconnect?: () => void;
  /** Sends a gated backend's session token; plain `fetch` by default. */
  fetchImpl?: SessionFetch;
  transportLocked?: boolean;
  /** serve-sim accepts asymmetric H.264 levels beyond Chrome's default 3.1. */
  raiseH264Level?: boolean;
}) {
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [audioTrack, setAudioTrack] = useState<MediaStreamTrack | null>(null);
  const [failure, setFailure] = useState<WebRtcStreamFailure | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A transport retry is under way: the hook reconnects by itself, and `error` says why.
  const [retrying, setRetrying] = useState(false);
  const [statsConnection, setStatsConnection] = useState<WebRtcStatsConnection | null>(null);
  const [streamStatsEnabled, setStreamStatsEnabled] = useState(false);
  const [retryGeneration, setRetryGeneration] = useState(0);
  const firstFrameTimeoutRef = useRef<number | undefined>(undefined);
  // @ref LLP 0012#inactive-duo-panels — an inactive Duo panel's silence is not a failure
  const judgeStallsRef = useRef(judgeStalls);
  judgeStallsRef.current = judgeStalls;
  // The live connection's deadline and watchdog, so a panel that becomes
  // active can start judging without reconnecting.
  const armStallDeadlineRef = useRef<(() => void) | null>(null);
  const invalidateStallsRef = useRef<(() => void) | null>(null);
  const firstFrameDecodedRef = useRef(false);
  const presentedFramesRef = useRef(0);
  const transportRetryAttemptRef = useRef(0);
  const stallReconnectAtRef = useRef<number | null>(null);
  const beforeDisconnectRef = useRef(onBeforeDisconnect);
  const expectContinuousFramesRef = useRef(expectContinuousFrames);
  const playbackWatchdogRef = useRef<PlaybackStallWatchdog | null>(null);
  // Source metadata can arrive after a healthy replacement peer has painted.
  useLayoutEffect(() => {
    expectContinuousFramesRef.current = expectContinuousFrames;
    playbackWatchdogRef.current?.setExpectContinuousFrames(expectContinuousFrames);
  }, [expectContinuousFrames]);
  // A media node remount changes the capture target, not the negotiated peer.
  useLayoutEffect(() => {
    beforeDisconnectRef.current = onBeforeDisconnect;
  }, [onBeforeDisconnect]);
  const statsListenersRef = useRef(new Set<(report: RTCStatsReport, at: number) => void>());
  const subscribeStats = useCallback<SubscribeClientStats>((listener) => {
    statsListenersRef.current.add(listener);
    return () => {
      statsListenersRef.current.delete(listener);
    };
  }, []);
  const streamStats = useWebRtcStreamStats(
    statsConnection,
    statsUrl,
    presentedFramesRef,
    streamStatsEnabled,
    fetchImpl,
    subscribeStats,
  );

  const markFrameDecoded = useCallback((presentedFrameDelta = 1) => {
    presentedFramesRef.current += presentedFrameDelta;
    if (firstFrameDecodedRef.current) return;
    firstFrameDecodedRef.current = true;
    transportRetryAttemptRef.current = 0;
    if (firstFrameTimeoutRef.current !== undefined) {
      window.clearTimeout(firstFrameTimeoutRef.current);
      firstFrameTimeoutRef.current = undefined;
    }
    setFailure(null);
    setError(null);
    setRetrying(false);
  }, []);

  // A server restart can be known before ICE detects that the old peer is gone.
  const restart = useCallback(() => {
    transportRetryAttemptRef.current = 0;
    setStream(null);
    setAudioTrack(null);
    setRetryGeneration((generation) => generation + 1);
  }, []);

  useEffect(() => {
    transportRetryAttemptRef.current = 0;
    stallReconnectAtRef.current = null;
  }, [
    enabled,
    offerUrl,
    closeUrl,
    closeBeaconUrl,
    statsUrl,
    codec,
    iceServers,
    iceTransportPolicy,
    sendIceServersInOffer,
    allowCodecFallback,
    expectContinuousFrames,
    transportLocked,
    raiseH264Level,
  ]);

  // Keep the connection effect last: test harnesses rerun the last effect to reconnect.
  useEffect(() => {
    if (judgeStalls) {
      armStallDeadlineRef.current?.();
    } else {
      // A panel that just went inactive may stay silent; do not judge it.
      invalidateStallsRef.current?.();
    }
  }, [judgeStalls]);

  useEffect(() => {
    if (!enabled || !offerUrl) return;
    setFailure(null);
    setRetrying(false);
    if (typeof RTCPeerConnection === "undefined" || typeof RTCRtpReceiver === "undefined") {
      setStream(null);
      setAudioTrack(null);
      setStatsConnection(null);
      setError("WebRTC is not supported by this browser.");
      setFailure({ sessionId: createSessionId(), kind: "permanent" });
      return;
    }

    let stopped = false;
    let peer: RTCPeerConnection | null = null;
    let peerClosed = false;
    let answerAudioAccepted = false;
    let cleanupAudioTrack: (() => void) | null = null;
    let retryTimer: number | undefined;
    let disconnectedTimer: number | undefined;
    let closePromise: Promise<void> | null = null;
    let failing = false;
    let trackReceived = false;
    let connectionReady = false;
    // One extra first-frame window when RTP is arriving, so a slow first paint
    // is not mistaken for a broken codec (serve-sim #161). Bounded: an
    // undecodable stream still falls back.
    let firstFrameGraceUsed = false;
    let firstFrameGeneration = 0;
    const lifecycleController = new AbortController();
    const sessionId = createSessionId();
    const servers = iceServers?.length ? iceServers : DEFAULT_ICE_SERVERS;
    setStream(null);
    setAudioTrack(null);
    setFailure(null);
    setError(null);
    firstFrameDecodedRef.current = false;
    if (firstFrameTimeoutRef.current !== undefined) {
      window.clearTimeout(firstFrameTimeoutRef.current);
      firstFrameTimeoutRef.current = undefined;
    }

    const closeRemoteSession = (keepalive = false): Promise<void> => {
      if (closePromise) return closePromise;
      closePromise = closeWebRtcSession({
        url: closeUrl,
        beaconUrl: closeBeaconUrl,
        sessionId,
        keepalive,
        fetchImpl,
      });
      return closePromise;
    };
    const releaseOnPageHide = () => void closeRemoteSession(true);
    window.addEventListener("pagehide", releaseOnPageHide);
    window.addEventListener("beforeunload", releaseOnPageHide);

    const clearFirstFrameTimeout = () => {
      firstFrameGeneration += 1;
      if (firstFrameTimeoutRef.current === undefined) return;
      window.clearTimeout(firstFrameTimeoutRef.current);
      firstFrameTimeoutRef.current = undefined;
    };

    const clearDisconnectedTimer = () => {
      if (disconnectedTimer === undefined) return;
      window.clearTimeout(disconnectedTimer);
      disconnectedTimer = undefined;
    };

    const clearAudioTrack = () => {
      cleanupAudioTrack?.();
      cleanupAudioTrack = null;
      setAudioTrack(null);
    };

    const closePeer = () => {
      clearFirstFrameTimeout();
      clearDisconnectedTimer();
      clearAudioTrack();
      if (peerClosed) return;
      peerClosed = true;
      if (peer) {
        try {
          beforeDisconnectRef.current?.();
        } catch {
          // Snapshot failures must not retain the peer or its server session.
        }
      }
      setStream(null);
      setStatsConnection((current) => (current?.sessionId === sessionId ? null : current));
      peer?.close();
    };

    const requestKeyframe = () => {
      try {
        onKeyframeNeeded?.();
      } catch {}
    };

    const failPermanently = (message: string) => {
      if (stopped || failing) return;
      failing = true;
      setRetrying(false);
      setError(message);
      setFailure({ sessionId, kind: "permanent" });
      closePeer();
      void closeRemoteSession();
    };

    const failCodec = () => {
      if (stopped || failing) return;
      failing = true;
      setRetrying(false);
      closePeer();
      void closeRemoteSession().finally(() => {
        if (!stopped) setFailure({ sessionId, kind: "codec", codec });
      });
    };

    const retryTransport = (message: string) => {
      if (stopped || failing) return;
      failing = true;
      setFailure(null);
      const attempt = transportRetryAttemptRef.current++;
      const delay = Math.min(
        TRANSPORT_RETRY_BASE_MS * 2 ** Math.min(attempt, 4),
        TRANSPORT_RETRY_MAX_MS,
      );
      requestKeyframe();
      setError(`${message} Retrying...`);
      setRetrying(true);
      closePeer();
      void closeRemoteSession();
      retryTimer = window.setTimeout(() => {
        if (!stopped) setRetryGeneration((generation) => generation + 1);
      }, delay);
    };

    const readSenderStats = async () => {
      if (!statsUrl) return null;
      try {
        return await requestWebRtcServerStats(
          statsUrl,
          sessionId,
          AbortSignal.any([lifecycleController.signal, AbortSignal.timeout(2_000)]),
          fetchImpl,
        );
      } catch {
        return null;
      }
    };

    const armFirstFrameTimeout = () => {
      if (
        stopped ||
        failing ||
        document.hidden ||
        !judgeStallsRef.current ||
        firstFrameDecodedRef.current ||
        !trackReceived ||
        !connectionReady ||
        firstFrameTimeoutRef.current !== undefined
      ) {
        return;
      }
      firstFrameTimeoutRef.current = window.setTimeout(() => {
        firstFrameTimeoutRef.current = undefined;
        if (stopped || firstFrameDecodedRef.current) return;
        const reading = firstFrameGeneration;
        void (async () => {
          const mediaArriving = await videoRtpArriving(peer);
          if (
            stopped ||
            failing ||
            firstFrameDecodedRef.current ||
            reading !== firstFrameGeneration
          )
            return;
          // @ref LLP 0012#hidden-tabs-and-startup-diagnosis — an encoding sender blames the transport, not the codec
          const sender = await readSenderStats();
          // A panel that went inactive during the reads may stay silent; drop
          // the verdict, and the deadline arms again when it is shown.
          if (
            stopped ||
            failing ||
            document.hidden ||
            !judgeStallsRef.current ||
            firstFrameDecodedRef.current ||
            reading !== firstFrameGeneration
          )
            return;
          // @ref LLP 0012#capture-reboot — rearm without consuming the normal first-paint grace
          if (sender?.capture?.rebooting === true) {
            firstFrameGraceUsed = false;
            armFirstFrameTimeout();
            return;
          }
          const encoded = sender?.encoder?.framesEncoded;
          const senderEncoding = !mediaArriving && typeof encoded === "number" ? encoded > 0 : null;
          const state = peer?.connectionState ?? "closed";
          const disposition = webRtcFailureDisposition("first-frame-timeout", state, {
            mediaArriving,
            senderEncoding,
          });
          if (disposition === "wait" && !firstFrameGraceUsed) {
            firstFrameGraceUsed = true;
            armFirstFrameTimeout();
          } else if (disposition !== "transport" && allowCodecFallback) {
            requestKeyframe();
            failCodec();
          } else {
            retryTransport("WebRTC did not establish a video path.");
          }
        })();
      }, FIRST_FRAME_TIMEOUT_MS);
    };

    const readable = () => !stopped && !failing && peer !== null && !document.hidden;
    const stall = startPlaybackStallWatchdog({
      peer: () => peer,
      readable,
      judgeable: () =>
        readable() &&
        peer?.connectionState === "connected" &&
        firstFrameDecodedRef.current &&
        judgeStallsRef.current,
      publish: (report, at) => {
        for (const listener of statsListenersRef.current) listener(report, at);
      },
      reconnectedAt: stallReconnectAtRef,
      failCodec: () =>
        allowCodecFallback ? failCodec() : retryTransport("WebRTC playback stalled."),
      retryTransport,
      expectContinuousFrames: expectContinuousFramesRef.current,
      capturePaused: async () => (await readSenderStats())?.capture?.rebooting === true,
    });
    playbackWatchdogRef.current = stall;
    armStallDeadlineRef.current = armFirstFrameTimeout;
    invalidateStallsRef.current = () => {
      clearFirstFrameTimeout();
      stall.invalidate();
    };

    // Like serve-sim, a used grace stays used across tab switches.
    const onVisibilityChange = () => {
      clearFirstFrameTimeout();
      if (!document.hidden) armFirstFrameTimeout();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    const waitForIce = (connection: RTCPeerConnection) =>
      new Promise<void>((resolve) => {
        if (connection.iceGatheringState === "complete") {
          resolve();
          return;
        }
        let timeout: number | undefined;
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          connection.removeEventListener("icegatheringstatechange", onState);
          if (timeout !== undefined) window.clearTimeout(timeout);
          resolve();
        };
        const onState = () => {
          if (connection.iceGatheringState === "complete") finish();
        };
        connection.addEventListener("icegatheringstatechange", onState);
        timeout = window.setTimeout(finish, ICE_GATHERING_TIMEOUT_MS);
      });

    void (async () => {
      try {
        peer = new RTCPeerConnection({
          iceServers: servers,
          iceTransportPolicy,
        });
        setStatsConnection({ peerConnection: peer, sessionId });

        const transceiver = peer.addTransceiver("video", { direction: "recvonly" });
        const capabilities = RTCRtpReceiver.getCapabilities("video");
        if (capabilities?.codecs.length && "setCodecPreferences" in transceiver) {
          transceiver.setCodecPreferences(preferredVideoCodecs(capabilities.codecs, codec));
        }
        // @ref LLP 0032#negotiation — offer recvonly audio after video so the video m-line stays first
        peer.addTransceiver("audio", { direction: "recvonly" });

        peer.ontrack = (event) => {
          if (stopped || peerClosed) return;
          if (event.track?.kind === "audio") {
            if (!answerAudioAccepted) return;
            cleanupAudioTrack?.();
            cleanupAudioTrack = null;
            const track = event.track;
            if (track.readyState === "ended") {
              setAudioTrack(null);
              return;
            }
            let audioActive = true;
            const revealAudio = () => {
              if (!audioActive || stopped || peerClosed || track.readyState === "ended") return;
              setAudioTrack(track);
            };
            const onAudioEnded = () => {
              if (!audioActive) return;
              audioActive = false;
              cleanupListeners();
              setAudioTrack((current) => (current === track ? null : current));
            };
            const cleanupListeners = () => {
              track.removeEventListener?.("unmute", revealAudio);
              track.removeEventListener?.("ended", onAudioEnded);
            };
            cleanupAudioTrack = () => {
              audioActive = false;
              cleanupListeners();
            };
            track.addEventListener?.("ended", onAudioEnded);
            if (track.muted === false) {
              revealAudio();
            } else {
              // @ref LLP 0032#negotiation — wait for first unmute (RTP arrival) before exposing audio
              track.addEventListener?.("unmute", revealAudio, { once: true });
            }
            return;
          }
          trackReceived = true;
          firstFrameDecodedRef.current = false;
          event.track.onended = () => retryTransport("WebRTC video track ended.");
          setStream(event.streams[0] ?? new MediaStream([event.track]));
          clearFirstFrameTimeout();
          armFirstFrameTimeout();
        };
        peer.onconnectionstatechange = () => {
          if (stopped || !peer) return;
          if (peer.connectionState === "connected") {
            connectionReady = true;
            clearDisconnectedTimer();
            armFirstFrameTimeout();
          } else if (peer.connectionState === "disconnected") {
            connectionReady = false;
            clearFirstFrameTimeout();
            if (disconnectedTimer === undefined) {
              disconnectedTimer = window.setTimeout(() => {
                disconnectedTimer = undefined;
                if (stopped || !peer || peer.connectionState === "connected") return;
                retryTransport("WebRTC remained disconnected.");
              }, DISCONNECTED_GRACE_MS);
            }
          } else if (peer.connectionState === "failed" || peer.connectionState === "closed") {
            retryTransport("WebRTC connection failed.");
          }
        };

        const offer = await peer.createOffer();
        await peer.setLocalDescription(offer);
        await waitForIce(peer);
        const local = peer.localDescription;
        if (!local) throw new Error("WebRTC offer was not created");
        const response = await postWebRtcOffer({
          url: offerUrl,
          fetchImpl,
          signal: lifecycleController.signal,
          requestTimeoutMs: SIGNALING_REQUEST_TIMEOUT_MS,
          busyRetryIntervalMs: BUSY_RETRY_INTERVAL_MS,
          busyRetryCount: BUSY_RETRY_COUNT,
          body: JSON.stringify(
            buildWebRtcOfferPayload({
              description: local,
              sessionId,
              codec,
              iceServers: servers,
              sendIceServersInOffer,
              raiseH264Level,
            }),
          ),
        });
        if (!response.ok) {
          const status = response.status;
          await response.body?.cancel();
          const message = `WebRTC offer failed: HTTP ${status}.`;
          if (isRetryableWebRtcOfferStatus(status, transportLocked)) retryTransport(message);
          else failPermanently(message);
          return;
        }
        const answer = (await response.json()) as RTCSessionDescriptionInit;
        if (stopped) {
          await closeRemoteSession(true);
          return;
        }
        answerAudioAccepted = answerAcceptsAudio(answer.sdp);
        try {
          await peer.setRemoteDescription(answer);
        } catch {
          failPermanently("WebRTC returned an invalid session description.");
        }
      } catch (caught) {
        if (stopped || lifecycleController.signal.aborted) return;
        if (caught instanceof WebRtcSignalingBusyError) {
          retryTransport("WebRTC signaling stayed busy for too long.");
          return;
        }
        const message =
          caught instanceof WebRtcSignalingTimeoutError
            ? "WebRTC signaling timed out."
            : "WebRTC signaling failed.";
        retryTransport(message);
      }
    })();

    return () => {
      stopped = true;
      stall.stop();
      if (playbackWatchdogRef.current === stall) playbackWatchdogRef.current = null;
      armStallDeadlineRef.current = null;
      invalidateStallsRef.current = null;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", releaseOnPageHide);
      window.removeEventListener("beforeunload", releaseOnPageHide);
      lifecycleController.abort();
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      closePeer();
      void closeRemoteSession(true);
    };
  }, [
    enabled,
    offerUrl,
    closeUrl,
    closeBeaconUrl,
    statsUrl,
    codec,
    iceServers,
    iceTransportPolicy,
    sendIceServersInOffer,
    allowCodecFallback,
    onKeyframeNeeded,
    retryGeneration,
    fetchImpl,
    transportLocked,
    raiseH264Level,
  ]);

  return {
    stream,
    audioTrack,
    audioAvailable: audioTrack !== null,
    failure,
    error,
    retrying,
    markFrameDecoded,
    restart,
    streamStats,
    setStreamStatsEnabled,
    subscribeStats,
  };
}

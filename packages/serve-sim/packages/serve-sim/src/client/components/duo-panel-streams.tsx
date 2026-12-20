import { useCallback, useEffect, useRef, useState } from "react";
import { SimulatorView } from "../simulator/simulator-view";
import { useMjpegStream } from "../hooks/use-mjpeg-stream";
import { useWebRtcStream } from "../hooks/use-webrtc-stream";
import type { StatsSubscriber } from "../hooks/use-stream-stats";
import { AVCC_FRAME_TIMEOUT_MS } from "../avcc-fallback";
import type { SimulatorStreamMode } from "../simulator/simulator-stream-routing";
import type { StreamConfig } from "../types";
import type { WebRtcCodec, WebRtcStreamFailure } from "../webrtc-codec-fallback";
import type { IceServer } from "../webrtc-ice";

export function duoPanelUrl(streamUrl: string, screenId: 1 | 3): string {
  const url = new URL(streamUrl);
  url.pathname = url.pathname.replace(/\/stream\.[^/]+$/, `/panel/${screenId}`);
  url.search = "";
  url.hash = "";
  return url.toString();
}

interface DuoPanelStreamsProps {
  streamUrl: string;
  mode: SimulatorStreamMode;
  activeScreenId?: number;
  playbackOverlayTarget?: HTMLElement | null;
  codec: WebRtcCodec;
  iceServers?: IceServer[];
  transportLocked?: boolean;
  onStreamingChange: (streaming: boolean) => void;
  onShownStatusChange?: (status: DuoShownStatus) => void;
  onAvccError: () => void;
  onWebRtcFailure: (failure: WebRtcStreamFailure) => void;
  onWebRtcPeerChange: (peer: DuoPanelPeer | null) => void;
}

export interface DuoPanelPeer {
  peerConnection: RTCPeerConnection | null;
  sessionId: string | null;
  statsUrl: string;
  /// This screen's own `getStats` reader. The panel shares it rather than opening a second.
  subscribeStats: StatsSubscriber;
  retry: () => void;
}

type PanelStatus = {
  streaming: boolean;
  error: string | null;
  failure: WebRtcStreamFailure | null;
  /// A transport retry is pending, so `error` names its cause rather than a failure.
  retrying: boolean;
  /// The browser paused the video; the panel's own recovery card covers the model.
  playbackIssue: boolean;
};
const EMPTY_STATUS: PanelStatus = {
  streaming: false,
  error: null,
  failure: null,
  retrying: false,
  playbackIssue: false,
};

/** What the 3D model shows for the displayed panel. */
export type DuoShownStatus = {
  error: string | null;
  playbackIssue: boolean;
  /// The session of the displayed panel's last failure, so the client can tell its failures
  /// from the hidden panel's.
  failureSession: string | null;
};
const EMPTY_DUO_SHOWN_STATUS: DuoShownStatus = {
  error: null,
  playbackIssue: false,
  failureSession: null,
};

/** Health belongs to the displayed panel; the other decoder can remain healthy independently. */
export function duoPanelStatus(
  mode: SimulatorStreamMode,
  screenId: number | undefined,
  panels: Record<1 | 3, PanelStatus>,
) {
  const panel = panels[screenId === 1 ? 1 : 3];
  // A transport retry's message names its cause, not a failure. A codec failure sets no error:
  // the next codec, or the client's ladder restart, takes over.
  const error = mode === "webrtc" && !panel.retrying ? panel.error : null;
  return {
    streaming: panel.streaming && !error,
    error,
    playbackIssue: panel.playbackIssue,
    failureSession: panel.failure?.sessionId ?? null,
  };
}

// Framebuffer dimensions only establish the hidden source view's layout.
// The scene reads each decoded frame's actual size for its texture mapping.
const PANEL_CONFIG: Record<1 | 3, StreamConfig> = {
  1: { width: 1398, height: 2034, screenId: 1, orientation: "portrait" },
  3: { width: 2007, height: 2853, screenId: 3, orientation: "portrait" },
};
const ignoreSourceTouch = () => {};

function DuoPanelStream({
  screenId,
  playbackGroup,
  streamUrl,
  mode,
  activeScreenId,
  playbackOverlayTarget,
  codec,
  iceServers,
  transportLocked,
  onStatusChange,
  onAvccError,
  onWebRtcFailure,
  onPeerChange,
}: Omit<
  DuoPanelStreamsProps,
  "onStreamingChange" | "onWebRtcPeerChange" | "onShownStatusChange"
> & {
  screenId: 1 | 3;
  playbackGroup: Set<() => void>;
  onStatusChange: (screenId: 1 | 3, status: PanelStatus) => void;
  onPeerChange: (screenId: 1 | 3, peer: DuoPanelPeer | null) => void;
}) {
  const url = duoPanelUrl(streamUrl, screenId);
  const mjpeg = useMjpegStream(mode === "mjpeg" ? `${url}/stream.mjpeg` : null);
  const webrtc = useWebRtcStream({
    offerUrl: `${url}/webrtc/offer`,
    closeUrl: `${url}/webrtc/close`,
    statsUrl: `${url}/webrtc/stats`,
    enabled: mode === "webrtc",
    codec,
    iceServers,
    transportLocked,
    judgeStalls: activeScreenId === screenId,
  });
  const [streaming, setStreaming] = useState(false);
  const [playbackIssue, setPlaybackIssue] = useState(false);
  useEffect(() => {
    onStatusChange(screenId, {
      streaming,
      error: webrtc.error,
      failure: webrtc.failure,
      retrying: webrtc.retrying,
      playbackIssue,
    });
  }, [
    screenId,
    streaming,
    webrtc.error,
    webrtc.failure,
    webrtc.retrying,
    playbackIssue,
    onStatusChange,
  ]);
  useEffect(() => {
    if (mode === "webrtc" && webrtc.failure) onWebRtcFailure(webrtc.failure);
  }, [mode, webrtc.failure, onWebRtcFailure]);
  useEffect(() => {
    onPeerChange(
      screenId,
      mode === "webrtc"
        ? {
            peerConnection: webrtc.peerConnection,
            sessionId: webrtc.sessionId,
            statsUrl: `${url}/webrtc/stats`,
            subscribeStats: webrtc.subscribeStats,
            retry: webrtc.retry,
          }
        : null,
    );
    return () => onPeerChange(screenId, null);
  }, [
    mode,
    screenId,
    url,
    webrtc.peerConnection,
    webrtc.sessionId,
    webrtc.subscribeStats,
    webrtc.retry,
    onPeerChange,
  ]);

  const decoded = useRef(false);
  const onDecodedFrame = useCallback(() => {
    decoded.current = true;
  }, []);
  useEffect(() => {
    decoded.current = false;
  }, [url, mode]);
  useEffect(() => {
    // An inactive panel may stay silent until iOS wakes it. Only the intended
    // display gets a startup deadline, and a previously decoded panel can idle
    // without permanently downgrading a working session to MJPEG.
    if (mode !== "avcc" || activeScreenId !== screenId || decoded.current) return;
    const timer = setTimeout(() => {
      if (!decoded.current) onAvccError();
    }, AVCC_FRAME_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [url, mode, activeScreenId, screenId, onAvccError]);
  return (
    <div
      data-duo-panel={screenId}
      style={{
        position: "absolute",
        inset: 0,
        visibility: activeScreenId === screenId ? "visible" : "hidden",
      }}
    >
      <SimulatorView
        key={mode}
        url={url}
        style={{ width: "100%", height: "100%" }}
        streamMode={mode}
        streamConfig={PANEL_CONFIG[screenId]}
        subscribeFrame={mode === "mjpeg" ? mjpeg.subscribeFrame : undefined}
        webRtcStream={webrtc.stream}
        onWebRtcFrame={webrtc.markFrameDecoded}
        streamError={webrtc.retrying ? null : webrtc.error}
        onAvccError={onAvccError}
        onAvccDecodedFrame={onDecodedFrame}
        onStreamingChange={setStreaming}
        onPlaybackIssueChange={setPlaybackIssue}
        onStreamTouch={ignoreSourceTouch}
        hideControls
        holdLastFrame={false}
        playbackGroup={playbackGroup}
        playbackOverlayTarget={activeScreenId === screenId ? playbackOverlayTarget : null}
      />
    </div>
  );
}

/** Both decoders stay mounted while the hinge moves; only the 3D scene handles input. */
export function DuoPanelStreams(props: DuoPanelStreamsProps) {
  const [playbackGroup] = useState(() => new Set<() => void>());
  const [statuses, setStatuses] = useState<Record<1 | 3, PanelStatus>>({
    1: EMPTY_STATUS,
    3: EMPTY_STATUS,
  });
  const [peers, setPeers] = useState<Record<1 | 3, DuoPanelPeer | null>>({ 1: null, 3: null });
  const onPeerChange = useCallback((screenId: 1 | 3, peer: DuoPanelPeer | null) => {
    setPeers((previous) =>
      previous[screenId] === peer ? previous : { ...previous, [screenId]: peer },
    );
  }, []);
  const onStatusChange = useCallback((screenId: 1 | 3, status: PanelStatus) => {
    setStatuses((previous) => ({ ...previous, [screenId]: status }));
  }, []);
  const { onStreamingChange, onShownStatusChange, onWebRtcPeerChange, activeScreenId } = props;
  const status = duoPanelStatus(props.mode, activeScreenId, statuses);
  useEffect(() => {
    const shown = peers[activeScreenId === 1 ? 1 : 3];
    onWebRtcPeerChange(
      shown && {
        ...shown,
        retry: () => {
          peers[1]?.retry();
          peers[3]?.retry();
        },
      },
    );
  }, [peers, activeScreenId, onWebRtcPeerChange]);
  useEffect(() => () => onWebRtcPeerChange(null), [onWebRtcPeerChange]);
  useEffect(() => {
    onStreamingChange(status.streaming);
  }, [status.streaming, onStreamingChange]);
  useEffect(() => () => onStreamingChange(false), [onStreamingChange]);
  useEffect(() => {
    onShownStatusChange?.({
      error: status.error,
      playbackIssue: status.playbackIssue,
      failureSession: status.failureSession,
    });
  }, [status.error, status.playbackIssue, status.failureSession, onShownStatusChange]);
  useEffect(() => () => onShownStatusChange?.(EMPTY_DUO_SHOWN_STATUS), [onShownStatusChange]);
  return (
    <>
      {([1, 3] as const).map((screenId) => (
        <DuoPanelStream
          key={screenId}
          {...props}
          screenId={screenId}
          playbackGroup={playbackGroup}
          onStatusChange={onStatusChange}
          onPeerChange={onPeerChange}
        />
      ))}
    </>
  );
}

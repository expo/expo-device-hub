import { ReloadIcon } from "../icons";
import type { StreamPhase } from "./stream-phase";

/// What covers the preview while the stream is down: a toast over the dimmed last frame while it
/// reconnects, and the cause with a Reload button once it has failed. Live draws nothing, and
/// neither does reconnecting or connecting while the browser has paused the video: its playback
/// card asks for the click that recovers it. Connecting draws a toast only with `connectingToast`;
/// the flat view draws its own, over its black screen.
export function StreamPhaseOverlay({
  phase,
  hadFrame,
  error,
  playbackIssue = false,
  connectingToast = false,
}: {
  phase: StreamPhase;
  hadFrame: boolean;
  error: string | null;
  playbackIssue?: boolean;
  connectingToast?: boolean;
}) {
  if (phase === "reconnecting" || (phase === "connecting" && connectingToast)) {
    if (playbackIssue) return null;
    const reconnecting = phase === "reconnecting";
    return (
      <div style={reconnecting ? reconnectingOverlayStyle : connectingOverlayStyle}>
        <div role="status" style={reconnectingToastStyle}>
          <Spinner size={14} />
          <span style={overlayLabelStyle}>{reconnecting ? "Reconnecting…" : "Connecting…"}</span>
        </div>
      </div>
    );
  }
  if (phase !== "failed") return null;
  return (
    <div role="alert" style={failedOverlayStyle}>
      <span style={{ color: "#fff", fontSize: 16, fontWeight: 600 }}>
        {hadFrame ? "Lost connection" : "Couldn't connect"}
      </span>
      <span style={{ color: "rgba(255,255,255,0.65)", fontSize: 13, maxWidth: 260 }}>{error}</span>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="mt-2 inline-flex h-[34px] items-center gap-1.5 rounded-full bg-white px-4 text-[13px] font-medium text-page hover:bg-gray-200"
      >
        <ReloadIcon size={14} />
        Reload
      </button>
    </div>
  );
}

export function Spinner({ size = 18 }: { size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className="animate-spin"
    >
      <path d="M21 12a9 9 0 1 1-6.22-8.56" stroke="#fff" strokeWidth={2.5} strokeLinecap="round" />
    </svg>
  );
}

export const overlayStyle: React.CSSProperties = {
  position: "absolute",
  inset: 0,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  background: "rgba(0,0,0,0.8)",
};

export const overlayLabelStyle: React.CSSProperties = {
  color: "rgba(255,255,255,0.8)",
  fontSize: 14,
  fontWeight: 500,
};

/// Nothing to dim before the first frame; the toast alone says the stream is on its way.
const connectingOverlayStyle: React.CSSProperties = {
  position: "absolute",
  inset: 0,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  pointerEvents: "none",
};

/// The last frame stays visible underneath, dimmed so it does not read as live. Touches pass
/// through: there is nothing here to click.
const reconnectingOverlayStyle: React.CSSProperties = {
  ...overlayStyle,
  pointerEvents: "none",
  background: "rgba(0,0,0,0.45)",
  backdropFilter: "blur(4px) saturate(0.6)",
  WebkitBackdropFilter: "blur(4px) saturate(0.6)",
};

const reconnectingToastStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  height: 36,
  padding: "0 14px",
  borderRadius: 18,
  background: "rgba(24,24,24,0.85)",
  border: "1px solid rgba(255,255,255,0.12)",
};

const failedOverlayStyle: React.CSSProperties = {
  ...overlayStyle,
  flexDirection: "column",
  gap: 6,
  padding: 24,
  textAlign: "center",
  background: "rgba(0,0,0,0.7)",
  backdropFilter: "blur(10px) grayscale(1)",
  WebkitBackdropFilter: "blur(10px) grayscale(1)",
};

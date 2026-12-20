import { useEffect, useRef, useState, type ReactNode } from "react";
import type { HingePose } from "../../hinge-control";
import type { StreamConfig } from "../types";
import { createDuoScene, type DuoSceneState } from "../simulator/duo-scene";
import { DuoHingeHandle } from "./duo-hinge-handle";
import type { DuoHingeCommands } from "../simulator/duo-hinge-commands";
import type { DuoView } from "../simulator/duo-view";
import type { StreamPhase } from "../simulator/stream-phase";
import { StreamPhaseOverlay } from "../simulator/stream-phase-overlay";

export interface DuoModelViewProps {
  angle?: number;
  pose?: HingePose | null;
  /** Preset framing intent; panel routing follows native display ownership after pending controls finish. */
  physicalPose?: HingePose | null;
  /** Face down with Table Mode, which elects the cover of a half-open device. */
  faceDown?: boolean;
  view?: DuoView;
  streamConfig?: StreamConfig | null;
  hingeCommands?: DuoHingeCommands;
  children: ReactNode | ((playbackOverlayTarget: HTMLDivElement | null) => ReactNode);
  onUnavailable?: () => void;
  /** The displayed stream's state. The stream views are hidden, so the model shows it. */
  streamStatus?: {
    phase: StreamPhase;
    hadFrame: boolean;
    error: string | null;
    playbackIssue: boolean;
  };
  cacheScreenOnFold?: boolean;
  sizeMode?: "physical" | "fill";
  onHingeAngleChange?: (angle: number) => void;
  onTouch?: (data: { type: "begin" | "move" | "end"; x: number; y: number; edge?: number }) => void;
  onMultiTouch?: (data: {
    type: "begin" | "move" | "end";
    x1: number;
    y1: number;
    x2: number;
    y2: number;
  }) => void;
  onScroll?: (data: { dx: number; dy: number; x: number; y: number }) => void;
}

/** The stream stays mounted while its decoded frames texture the articulated model. */
export function DuoModelView({ children, ...props }: DuoModelViewProps) {
  const host = useRef<HTMLDivElement>(null);
  const source = useRef<HTMLDivElement>(null);
  const hingeHandle = useRef<HTMLDivElement>(null);
  const oppositeHingeHandle = useRef<HTMLDivElement>(null);
  const latest = useRef<DuoSceneState>(props);
  latest.current = props;
  const [status, setStatus] = useState<"loading" | "ready" | "unavailable">("loading");
  const [playbackOverlayTarget, setPlaybackOverlayTarget] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!host.current || !source.current) return;
    let disposed = false;
    const scene = createDuoScene(
      host.current,
      source.current,
      () => latest.current,
      {
        ready: () => {
          if (!disposed) setStatus("ready");
        },
        error: () => {
          if (!disposed) {
            setStatus("unavailable");
            latest.current.onUnavailable?.();
          }
        },
      },
      { left: hingeHandle.current ?? undefined, right: oppositeHingeHandle.current ?? undefined },
    );
    return () => {
      disposed = true;
      scene.dispose();
    };
  }, []);

  return (
    <div style={{ position: "relative", width: "100%", height: "100%" }} data-duo-model={status}>
      <div
        ref={source}
        // Hidden texture sources: their own overlays and buttons must not take focus.
        inert={status !== "unavailable"}
        style={
          status === "unavailable"
            ? { width: "100%", height: "100%" }
            : {
                position: "absolute",
                inset: 0,
                opacity: 0,
                pointerEvents: "none",
                overflow: "hidden",
              }
        }
      >
        {typeof children === "function" ? children(playbackOverlayTarget) : children}
      </div>
      <div
        ref={host}
        role="img"
        aria-label={`iPhone Duo 3D preview, ${props.pose ?? "custom"} pose${props.angle === undefined ? "" : `, ${Math.round(props.angle)} degrees`}`}
        style={{
          position: "absolute",
          inset: 0,
          overflow: "hidden",
          display: status === "unavailable" ? "none" : undefined,
          touchAction: "none",
        }}
      />
      <DuoHingeHandle
        handleRef={hingeHandle}
        side="left"
        angle={props.angle ?? (props.streamConfig?.screenId === 1 ? 0 : 180)}
        onChange={status === "ready" ? props.onHingeAngleChange : undefined}
      />
      <DuoHingeHandle
        handleRef={oppositeHingeHandle}
        side="right"
        angle={props.angle ?? (props.streamConfig?.screenId === 1 ? 0 : 180)}
        onChange={status === "ready" ? props.onHingeAngleChange : undefined}
      />
      {status === "loading" && (
        <span
          role="status"
          className="absolute inset-0 flex items-center justify-center text-xs text-white/60"
        >
          Loading iPhone Duo…
        </span>
      )}
      {/* Loading draws its own label; unavailable shows the panels, with their own overlays. */}
      {props.streamStatus && status === "ready" && (
        <StreamPhaseOverlay {...props.streamStatus} connectingToast />
      )}
      {/* @ref LLP 0002#browser-playback-permission — recovery must escape the hidden texture sources */}
      <div
        ref={setPlaybackOverlayTarget}
        style={{ position: "absolute", inset: 0, pointerEvents: "none", zIndex: 3 }}
      />
      {status === "unavailable" && (
        <span
          role="status"
          className="absolute bottom-2 inset-x-0 text-center text-xs text-white/60 pointer-events-none"
        >
          3D preview unavailable. Showing the live display.
        </span>
      )}
    </div>
  );
}

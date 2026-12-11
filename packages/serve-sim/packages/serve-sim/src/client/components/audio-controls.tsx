import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
  type SyntheticEvent,
} from "react";
import { createPortal } from "react-dom";
import { Volume, Volume1, Volume2, VolumeX } from "lucide-react";
import {
  DeviceAudioController,
  loadSavedAudioVolume,
  saveAudioVolume,
} from "../simulator/audio-playback";

export interface AudioControlsProps {
  audioTrack: MediaStreamTrack | null;
  /** Optional WebRTC stats fallback signal when AudioContext starts suspended. */
  statsAudioActive?: boolean;
  /** Undefined renders outside the screen; HTMLElement portals into Duo overlay; null suppresses. */
  portalTarget?: HTMLElement | null;
  /** Changing this (e.g. switching simulator URL) resets mute back to on for the new preview. */
  resetKey?: string;
}

type Placement =
  | { kind: "actions-row"; target: HTMLElement }
  | { kind: "presentation"; target: HTMLElement }
  | { kind: "duo-overlay"; target: HTMLElement }
  | { kind: "inline" };

const BLUR: CSSProperties = { backdropFilter: "blur(12px)", WebkitBackdropFilter: "blur(12px)" };
const PLACEMENT_STYLES: Partial<Record<Placement["kind"], CSSProperties>> = {
  presentation: { position: "fixed", bottom: 12, right: 12, zIndex: 50, ...BLUR },
  "duo-overlay": {
    position: "absolute",
    bottom: 8,
    left: "50%",
    transform: "translateX(-50%)",
    zIndex: 2,
    maxWidth: "calc(100% - 16px)",
    ...BLUR,
  },
  inline: { alignSelf: "center", margin: "6px 0", maxWidth: "calc(100% - 16px)" },
};
const STOP_EVENTS = {
  onPointerDown: stopSurfacePropagation,
  onMouseDown: stopSurfacePropagation,
  onTouchStart: stopSurfacePropagation,
  onWheel: stopSurfacePropagation,
  onClick: stopSurfacePropagation,
};

function resolveScopedRoot(anchor: HTMLElement | null): HTMLElement | null {
  return anchor?.closest<HTMLElement>("[data-input-socket-open]") ?? null;
}

function resolvePlacement(
  anchor: HTMLElement | null,
  portalTarget: HTMLElement | null | undefined,
): Placement {
  const previewRoot = resolveScopedRoot(anchor);
  if (previewRoot) {
    // Scoped to this preview's own toolbar row so multiple SimulatorViews never collide.
    const actionsRow = previewRoot.querySelector<HTMLElement>(
      '[data-simulator-toolbar][aria-label="Simulator actions"]',
    )?.parentElement;
    if (actionsRow) return { kind: "actions-row", target: actionsRow };
    if (
      previewRoot.querySelector('[aria-label="Exit full screen"]') &&
      typeof document !== "undefined" &&
      document.body
    ) {
      return { kind: "presentation", target: document.body };
    }
  }
  return portalTarget ? { kind: "duo-overlay", target: portalTarget } : { kind: "inline" };
}

function samePlacement(a: Placement, b: Placement): boolean {
  if (a.kind !== b.kind) return false;
  return a.kind === "inline" || b.kind === "inline" ? true : a.target === b.target;
}

function stopSurfacePropagation(event: SyntheticEvent) {
  event.stopPropagation();
}

/**
 * Mute button, volume slider, and muted-sound-playing indicator for WebRTC device audio.
 * Always starts muted; unmute runs synchronously inside the button's click gesture.
 */
export function AudioControls({
  audioTrack,
  statsAudioActive = false,
  portalTarget,
  resetKey,
}: AudioControlsProps) {
  const [muted, setMuted] = useState(true);
  const [volume, setVolume] = useState(() => loadSavedAudioVolume());
  const [analyserActive, setAnalyserActive] = useState(false);

  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const controllerRef = useRef<DeviceAudioController | null>(null);
  const volumeRef = useRef(volume);
  volumeRef.current = volume;
  const lastSavedVolumeRef = useRef<number | null>(null);

  const activeTrack = portalTarget === null ? null : audioTrack;
  const [placement, setPlacement] = useState<Placement>(() =>
    portalTarget ? { kind: "duo-overlay", target: portalTarget } : { kind: "inline" },
  );

  useEffect(() => {
    const controller = new DeviceAudioController({
      initialVolume: volumeRef.current,
      onMutedChange: setMuted,
      onActivityChange: setAnalyserActive,
    });
    controllerRef.current = controller;
    return () => {
      controller.dispose();
      if (controllerRef.current === controller) controllerRef.current = null;
    };
  }, []);

  const prevResetKeyRef = useRef(resetKey);
  useEffect(() => {
    if (prevResetKeyRef.current !== resetKey) {
      prevResetKeyRef.current = resetKey;
      controllerRef.current?.resetForNewPreview();
    }
    controllerRef.current?.setTrack(activeTrack);
  }, [activeTrack, resetKey]);

  useEffect(() => {
    if (!activeTrack) return;
    const sync = () => {
      const next = resolvePlacement(anchorRef.current, portalTarget);
      setPlacement((prev) => (samePlacement(prev, next) ? prev : next));
    };
    sync();
    const previewRoot = resolveScopedRoot(anchorRef.current);
    let observeTarget: HTMLElement | null = anchorRef.current;
    while (observeTarget?.parentElement && observeTarget.parentElement !== previewRoot) {
      observeTarget = observeTarget.parentElement;
    }
    observeTarget = observeTarget?.parentElement === previewRoot ? observeTarget : previewRoot;
    const ObserverCtor =
      typeof MutationObserver !== "undefined"
        ? MutationObserver
        : typeof window !== "undefined"
          ? window.MutationObserver
          : undefined;
    if (!observeTarget || !ObserverCtor) return;
    const observer = new ObserverCtor(sync);
    observer.observe(observeTarget, { childList: true });
    return () => observer.disconnect();
  }, [activeTrack, portalTarget]);

  if (!activeTrack) return <span ref={anchorRef} style={{ display: "none" }} />;

  const playingWhileMuted = muted && (analyserActive || statsAudioActive);
  const volumePercent = Math.round(volume * 100);
  // Distinct Volume cone icon when unmuted at 0% so it never looks identical to muted (VolumeX).
  const VolumeIcon = muted ? VolumeX : volume === 0 ? Volume : volume < 0.5 ? Volume1 : Volume2;

  const handleMuteToggle = (event: SyntheticEvent) => {
    event.stopPropagation();
    const controller = controllerRef.current;
    if (!controller) return;
    if (muted) controller.unmute();
    else controller.mute();
  };

  const handleVolumeChange = (event: ChangeEvent<HTMLInputElement>) => {
    event.stopPropagation();
    const next = Number(event.target.value) / 100;
    setVolume(next);
    controllerRef.current?.setVolume(next);
    if (lastSavedVolumeRef.current !== next) {
      lastSavedVolumeRef.current = next;
      saveAudioVolume(next);
    }
  };

  const control = (
    <div
      data-testid="audio-controls"
      data-audio-placement={placement.kind}
      role="group"
      aria-label="Device audio controls"
      {...STOP_EVENTS}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        flexShrink: 0,
        pointerEvents: "auto",
        borderRadius: 18,
        padding: "6px 10px 6px 8px",
        background:
          placement.kind === "actions-row"
            ? "var(--serve-sim-panel-bg, #181818)"
            : "var(--serve-sim-panel-bg-translucent, rgba(24, 24, 24, 0.84))",
        border: playingWhileMuted
          ? "1px solid rgba(165, 180, 252, 0.55)"
          : "1px solid rgba(255, 255, 255, 0.1)",
        boxShadow: "0 1px 2px rgba(0, 0, 0, 0.25)",
        ...PLACEMENT_STYLES[placement.kind],
      }}
    >
      <button
        type="button"
        data-testid="audio-mute-button"
        data-audio-icon={muted ? "muted" : volume === 0 ? "zero" : volume < 0.5 ? "low" : "high"}
        aria-label="Device audio"
        aria-pressed={!muted}
        title={
          muted
            ? playingWhileMuted
              ? "Unmute device audio (device is playing sound)"
              : "Unmute device audio"
            : "Mute device audio"
        }
        onClick={handleMuteToggle}
        style={{
          width: 28,
          height: 28,
          flexShrink: 0,
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 0,
          border: "none",
          borderRadius: 9999,
          background: muted ? "rgba(255, 255, 255, 0.08)" : "rgba(165, 180, 252, 0.22)",
          color: muted ? "#e5e5e7" : "#ffffff",
          cursor: "pointer",
        }}
      >
        <VolumeIcon size={16} strokeWidth={1.85} aria-hidden="true" />
      </button>
      {playingWhileMuted && (
        <span
          data-testid="audio-playing-indicator"
          role="status"
          aria-label="Device is playing sound"
          title="Device is playing sound"
          className="serve-sim-audio-bars"
        >
          <span className="serve-sim-audio-bar" />
          <span className="serve-sim-audio-bar" />
          <span className="serve-sim-audio-bar" />
        </span>
      )}
      <input
        type="range"
        data-testid="audio-volume-slider"
        min={0}
        max={100}
        step={1}
        value={volumePercent}
        aria-label="Device audio volume"
        aria-valuetext={`${volumePercent}%`}
        onChange={handleVolumeChange}
        style={{
          width: 72,
          minWidth: 44,
          flexShrink: 1,
          height: 4,
          margin: 0,
          cursor: "pointer",
          accentColor: "var(--color-accent, #a5b4fc)",
        }}
      />
    </div>
  );

  return (
    <>
      <span ref={anchorRef} style={{ display: "none" }} />
      {placement.kind === "inline" ? control : createPortal(control, placement.target)}
    </>
  );
}

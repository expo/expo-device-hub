import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
  type SyntheticEvent,
} from "react";
import { createPortal } from "react-dom";
import { Volume, Volume1, Volume2, VolumeX } from "lucide-react";
import { loadSavedAudioVolume, saveAudioVolume } from "../audio-volume";
import { DeviceAudioController } from "../simulator/audio-playback";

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

function resolvePlacement(
  anchor: HTMLElement | null,
  portalTarget: HTMLElement | null | undefined,
): Placement {
  const previewRoot = anchor?.closest<HTMLElement>("[data-input-socket-open]") ?? null;
  if (previewRoot) {
    // Scoped to this preview's own toolbar row so multiple SimulatorViews never collide.
    const actionsRow = previewRoot.querySelector<HTMLElement>(
      '[data-simulator-toolbar][aria-label="Simulator actions"]',
    )?.parentElement;
    if (actionsRow) return { kind: "actions-row", target: actionsRow };
    // Full screen and ?embed=1 have no actions row; inline would sit inside the device screen.
    if (typeof document !== "undefined" && document.body) {
      return { kind: "presentation", target: document.body };
    }
  }
  return portalTarget ? { kind: "duo-overlay", target: portalTarget } : { kind: "inline" };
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

  // Layout effect: place the control before paint, so it never flashes inline first.
  useLayoutEffect(() => {
    if (!activeTrack) return;
    const sync = () => {
      const next = resolvePlacement(anchorRef.current, portalTarget);
      setPlacement((prev) =>
        prev.kind === next.kind &&
        (prev.kind === "inline" || next.kind === "inline" || prev.target === next.target)
          ? prev
          : next,
      );
    };
    sync();
    const previewRoot = anchorRef.current?.closest<HTMLElement>("[data-input-socket-open]") ?? null;
    let observeTarget: HTMLElement | null = anchorRef.current;
    while (observeTarget?.parentElement && observeTarget.parentElement !== previewRoot) {
      observeTarget = observeTarget.parentElement;
    }
    observeTarget = observeTarget?.parentElement === previewRoot ? observeTarget : previewRoot;
    const ObserverCtor =
      globalThis.MutationObserver ??
      (typeof window !== "undefined" ? window.MutationObserver : undefined);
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
    if (muted) controllerRef.current?.unmute();
    else controllerRef.current?.mute();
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
      className="pointer-events-auto inline-flex shrink-0 items-center gap-1.5 rounded-[18px] py-1.5 pl-2 pr-2.5 shadow-sm"
      {...STOP_EVENTS}
      style={{
        background:
          placement.kind === "actions-row"
            ? "var(--serve-sim-panel-bg, #181818)"
            : "var(--serve-sim-panel-bg-translucent, rgba(24, 24, 24, 0.84))",
        border: playingWhileMuted
          ? "1px solid rgba(165, 180, 252, 0.55)"
          : "1px solid rgba(255, 255, 255, 0.1)",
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
        className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 p-0"
        style={{
          background: muted ? "rgba(255, 255, 255, 0.08)" : "rgba(165, 180, 252, 0.22)",
          color: muted ? "#e5e5e7" : "#ffffff",
        }}
      >
        <VolumeIcon size={16} strokeWidth={1.85} aria-hidden="true" />
      </button>
      {playingWhileMuted && (
        <span
          data-testid="audio-playing-indicator"
          role="img"
          aria-label="Device is playing sound"
          title="Device is playing sound"
          className="inline-flex h-[12px] shrink-0 items-center gap-[2px]"
        >
          {["0s", "0.2s", "0.4s"].map((delay) => (
            <span
              key={delay}
              className="serve-sim-audio-bar h-full w-[2px] origin-bottom rounded-[1px]"
              style={{ animationDelay: delay }}
            />
          ))}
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
        className="m-0 h-1 w-[72px] min-w-[44px] shrink cursor-pointer"
        style={{ accentColor: "var(--color-accent, #a5b4fc)" }}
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

import { useEffect, useRef, useState, type ChangeEvent, type SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import { Volume1, Volume2, VolumeX } from "lucide-react";
import { DeviceAudioController } from "../simulator/audio-playback";
import { loadSavedAudioVolume, saveAudioVolume } from "../webrtc-audio";

export interface AudioControlsProps {
  audioTrack: MediaStreamTrack | null;
  /** Optional WebRTC stats fallback signal when AudioContext starts suspended. */
  statsAudioActive?: boolean;
  /** Undefined renders inline; HTMLElement portals into Duo overlay; null suppresses rendering. */
  portalTarget?: HTMLElement | null;
  /** Changing this (e.g. switching simulator URL) resets mute back to on for the new preview. */
  resetKey?: string;
}

function stopSurfacePropagation(event: SyntheticEvent) {
  event.stopPropagation();
}

/**
 * Mute button, volume slider, and muted-sound-playing indicator for WebRTC device audio.
 * Always starts muted; unmute runs synchronously inside the button's click gesture.
 * @ref LLP 0032#browser-playback — muted default, click-to-unmute, remembered volume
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

  const controllerRef = useRef<DeviceAudioController | null>(null);
  const volumeRef = useRef(volume);
  volumeRef.current = volume;

  const suppressed = portalTarget === null;
  const activeTrack = suppressed ? null : audioTrack;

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

  if (!activeTrack) return null;

  const playingWhileMuted = muted && (analyserActive || statsAudioActive);
  const volumePercent = Math.round(volume * 100);
  const VolumeIcon = muted || volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2;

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
    saveAudioVolume(next);
  };

  const control = (
    <div
      data-testid="audio-controls"
      role="group"
      aria-label="Device audio controls"
      onPointerDown={stopSurfacePropagation}
      onMouseDown={stopSurfacePropagation}
      onTouchStart={stopSurfacePropagation}
      onWheel={stopSurfacePropagation}
      onClick={stopSurfacePropagation}
      style={{
        position: "absolute",
        bottom: 12,
        right: 12,
        zIndex: 2,
        pointerEvents: "auto",
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        maxWidth: "calc(100% - 24px)",
        padding: "4px 10px 4px 6px",
        borderRadius: 9999,
        background: "var(--serve-sim-panel-bg-translucent, rgba(24, 24, 24, 0.78))",
        border: playingWhileMuted
          ? "1px solid rgba(165, 180, 252, 0.55)"
          : "1px solid rgba(255, 255, 255, 0.14)",
        backdropFilter: "blur(12px)",
        WebkitBackdropFilter: "blur(12px)",
        boxShadow: "0 4px 16px rgba(0, 0, 0, 0.35)",
      }}
    >
      <button
        type="button"
        data-testid="audio-mute-button"
        aria-label={muted ? "Unmute device audio" : "Mute device audio"}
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

  return portalTarget ? createPortal(control, portalTarget) : control;
}

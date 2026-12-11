import { type CSSProperties, type SyntheticEvent } from "react";

import { type DeviceAudioState } from "./useDeviceAudio";

export interface AudioControlsProps {
  audio: DeviceAudioState;
}

const CONTAINER_STYLE: CSSProperties = {
  position: "absolute",
  right: 14,
  bottom: 14,
  zIndex: 10,
  display: "flex",
  alignItems: "center",
  gap: 6,
  height: 32,
  padding: "0 10px 0 4px",
  borderRadius: "var(--expo-radius-full, 9999px)",
  backgroundColor: "var(--expo-theme-background-element, Canvas)",
  border: "1px solid var(--expo-theme-border-default, GrayText)",
  boxShadow: "var(--expo-theme-shadows-sm, none)",
  color: "var(--expo-theme-text-default, CanvasText)",
  fontFamily: "var(--expo-font-sans, sans-serif)",
  userSelect: "none",
  WebkitUserSelect: "none",
  touchAction: "auto",
  transition: "border-color var(--hub-motion-base, 150ms) ease",
};

// `hub-pressable` owns background-color, box-shadow, transform, transition, and outline.
const MUTE_BUTTON_STYLE = {
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  position: "relative",
  width: 24,
  height: 24,
  padding: 0,
  border: "none",
  borderRadius: "var(--expo-radius-full, 9999px)",
  color: "var(--expo-theme-icon-default, CanvasText)",
  cursor: "pointer",
  flexShrink: 0,
  "--hub-pressable-bg": "transparent",
  "--hub-pressable-bg-hover": "var(--expo-theme-background-hover, ButtonFace)",
} as CSSProperties;

const SLIDER_STYLE: CSSProperties = {
  width: 72,
  height: 16,
  margin: 0,
  cursor: "pointer",
  accentColor: "var(--expo-theme-icon-info, Highlight)",
};

const ACTIVITY_DOT_STYLE: CSSProperties = {
  position: "absolute",
  top: 2,
  right: 2,
  width: 6,
  height: 6,
  borderRadius: "var(--expo-radius-full, 9999px)",
  backgroundColor: "var(--expo-theme-icon-info, Highlight)",
  pointerEvents: "none",
};

const ACTIVE_CONTAINER_STYLE: CSSProperties = {
  ...CONTAINER_STYLE,
  borderColor: "var(--expo-theme-border-info, Highlight)",
};
const ACTIVE_BUTTON_STYLE = {
  ...MUTE_BUTTON_STYLE,
  color: "var(--expo-theme-icon-info, Highlight)",
} as CSSProperties;

function stopOverlayEvent(event: SyntheticEvent): void {
  event.stopPropagation();
}

function SpeakerIcon({ muted, volume }: { muted: boolean; volume: number }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
      {muted || volume === 0 ? (
        <path d="M22 9l-6 6M16 9l6 6" />
      ) : (
        <>
          {volume > 0 && <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />}
          {volume >= 0.5 && <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />}
        </>
      )}
    </svg>
  );
}

// @ref LLP 0032#browser-playback — mute button, volume slider, and muted sound-activity indicator on the device view
/**
 * Floating audio overlay rendered on the device view while WebRTC audio is available.
 * Always starts muted; clicking the mute button unmutes in that gesture.
 */
export function AudioControls({ audio }: AudioControlsProps) {
  if (!audio.available) return null;

  const { muted, volume, playingSound, toggleMute, setVolume, volumeSupported } = audio;
  const volumePercent = Math.round(volume * 100);
  const showPlayingIndicator = muted && playingSound;
  const muteLabel = showPlayingIndicator
    ? "Unmute device audio (device is playing sound)"
    : muted
      ? "Unmute device audio"
      : "Mute device audio";

  return (
    <div
      role="group"
      aria-label="Device audio controls"
      data-testid="device-audio-controls"
      data-audio-controls="true"
      data-audio-muted={muted ? "true" : "false"}
      data-audio-playing={showPlayingIndicator ? "true" : "false"}
      style={showPlayingIndicator ? ACTIVE_CONTAINER_STYLE : CONTAINER_STYLE}
      onPointerDown={stopOverlayEvent}
      onPointerMove={stopOverlayEvent}
      onPointerUp={stopOverlayEvent}
      onClick={stopOverlayEvent}
      onKeyDown={stopOverlayEvent}
      onKeyUp={stopOverlayEvent}
      onWheel={stopOverlayEvent}
    >
      <button
        type="button"
        className="hub-pressable"
        aria-label={muteLabel}
        aria-pressed={!muted}
        title={muteLabel}
        data-testid="device-audio-mute-button"
        style={showPlayingIndicator ? ACTIVE_BUTTON_STYLE : MUTE_BUTTON_STYLE}
        onClick={toggleMute}
      >
        <SpeakerIcon muted={muted} volume={volume} />
        {showPlayingIndicator && (
          <span
            data-testid="device-audio-playing-indicator"
            aria-hidden="true"
            style={ACTIVITY_DOT_STYLE}
          />
        )}
      </button>
      <input
        type="range"
        min={0}
        max={1}
        step={0.01}
        value={volume}
        disabled={!volumeSupported}
        aria-label="Device audio volume"
        aria-valuetext={`${volumePercent}%`}
        title={
          volumeSupported
            ? `Volume ${volumePercent}%`
            : "Volume adjustment is not supported in this browser"
        }
        data-testid="device-audio-volume-slider"
        style={SLIDER_STYLE}
        onChange={(event) => {
          setVolume(Number(event.target.value));
        }}
      />
    </div>
  );
}

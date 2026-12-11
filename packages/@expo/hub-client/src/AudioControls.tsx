import { type CSSProperties, type SyntheticEvent } from "react";

import { type DeviceAudioState } from "./useDeviceAudio";

export interface AudioControlsProps {
  audio: DeviceAudioState;
  /** `"below-frame"` anchors outside the clipped screen below PhoneFrame; `"overlay"` pins inside standalone surfaces. */
  placement?: "overlay" | "below-frame";
}

const BASE_STYLE: CSSProperties = {
  position: "absolute",
  zIndex: 10,
  display: "flex",
  alignItems: "center",
  gap: 6,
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

const stop = (event: SyntheticEvent) => event.stopPropagation();
const STOP_EVENTS = {
  onPointerDown: stop,
  onPointerMove: stop,
  onPointerUp: stop,
  onClick: stop,
  onKeyDown: stop,
  onKeyUp: stop,
  onWheel: stop,
};

// @ref LLP 0032#browser-playback — mute button, volume slider, and muted sound-activity indicator on the device view
export function AudioControls({ audio, placement = "overlay" }: AudioControlsProps) {
  if (!audio.available) return null;

  const { muted, volume, playingSound, toggleMute, setVolume, volumeSupported } = audio;
  const pct = Math.round(volume * 100);
  const active = muted && playingSound;
  const label = active
    ? "Unmute device audio (device is playing sound)"
    : muted
      ? "Unmute device audio"
      : "Mute device audio";
  const containerStyle: CSSProperties = {
    ...BASE_STYLE,
    ...(placement === "below-frame"
      ? { top: "calc(100% + 2px)", left: "50%", transform: "translateX(-50%)", height: 28 }
      : { right: 14, bottom: 14, height: 32 }),
    ...(active ? { borderColor: "var(--expo-theme-border-info, Highlight)" } : {}),
  };

  return (
    <div
      role="group"
      aria-label="Device audio controls"
      data-testid="device-audio-controls"
      data-audio-controls="true"
      data-audio-placement={placement}
      data-audio-muted={muted ? "true" : "false"}
      data-audio-playing={active ? "true" : "false"}
      style={containerStyle}
      {...STOP_EVENTS}
    >
      <button
        type="button"
        className="hub-pressable"
        aria-label={label}
        title={label}
        data-testid="device-audio-mute-button"
        style={
          active
            ? { ...MUTE_BUTTON_STYLE, color: "var(--expo-theme-icon-info, Highlight)" }
            : MUTE_BUTTON_STYLE
        }
        onClick={toggleMute}
      >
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
        {active && (
          <span
            data-testid="device-audio-playing-indicator"
            aria-hidden="true"
            style={{
              position: "absolute",
              top: 2,
              right: 2,
              width: 6,
              height: 6,
              borderRadius: "var(--expo-radius-full, 9999px)",
              backgroundColor: "var(--expo-theme-icon-info, Highlight)",
              pointerEvents: "none",
            }}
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
        aria-valuetext={`${pct}%`}
        title={
          volumeSupported ? `Volume ${pct}%` : "Volume adjustment is not supported in this browser"
        }
        data-testid="device-audio-volume-slider"
        style={{
          width: 72,
          height: 16,
          margin: 0,
          cursor: "pointer",
          accentColor: "var(--expo-theme-icon-info, Highlight)",
        }}
        onChange={(event) => setVolume(Number(event.target.value))}
      />
    </div>
  );
}

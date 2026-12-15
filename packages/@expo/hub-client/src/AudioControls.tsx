import { type CSSProperties, type SyntheticEvent } from "react";

import { type DeviceAudioState } from "./useDeviceAudio";

export interface AudioControlsProps {
  audio: DeviceAudioState;
  /**
   * `"overlay"` pins the controls to the bottom-right corner inside the device view.
   * `"below-frame"` centers them just below the frame, outside the screen.
   */
  placement?: "overlay" | "below-frame";
  /**
   * A press on the mute button takes no focus, so a consumer's keyboard capture input keeps a
   * mobile browser's keyboard open. The slider still takes focus, so that it can be dragged.
   */
  preserveKeyboardFocus?: boolean;
}

// A deliberate exception to the style guide (packages/expo-device-hub/AGENTS.md): the website
// renders this component through `DeviceScreen` without `@expo/hub-components`, so it cannot use
// `IconButton`, `tone`, `layer` or `opacity`. It reads the same CSS variables, with system-color
// fallbacks for a page without that theme, and keeps the token values it needs here.
const TOKENS = {
  radiusFull: "var(--expo-radius-full, 9999px)",
  /** `tone.info` */
  info: {
    icon: "var(--expo-theme-icon-info, Highlight)",
    border: "var(--expo-theme-border-info, Highlight)",
  },
  /** Above the screen's own layers: `layer.screenOverlay` is 2. */
  layerAboveScreen: 3,
  /** `opacity.disabled` */
  disabledOpacity: 0.5,
};

const CONTAINER_STYLE: CSSProperties = {
  position: "absolute",
  zIndex: TOKENS.layerAboveScreen,
  display: "flex",
  alignItems: "center",
  gap: 6,
  boxSizing: "border-box",
  padding: "0 10px 0 2px",
  borderRadius: TOKENS.radiusFull,
  backgroundColor: "var(--expo-theme-background-element, Canvas)",
  // Longhands: React would clear a borderColor set next to a `border` shorthand badly.
  borderWidth: 1,
  borderStyle: "solid",
  borderColor: "var(--expo-theme-border-default, GrayText)",
  boxShadow: "var(--expo-theme-shadows-sm, none)",
  userSelect: "none",
  WebkitUserSelect: "none",
};

const PLACEMENT_STYLE: Record<NonNullable<AudioControlsProps["placement"]>, CSSProperties> = {
  overlay: { right: 12, bottom: 12, height: 32 },
  // The stream toolbar starts 32px below the frame; this pill ends 30px below it.
  "below-frame": {
    top: "calc(100% + 2px)",
    left: "50%",
    transform: "translateX(-50%)",
    height: 28,
  },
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
  borderRadius: TOKENS.radiusFull,
  color: "var(--expo-theme-icon-default, CanvasText)",
  cursor: "pointer",
  flexShrink: 0,
  "--hub-pressable-bg": "transparent",
  "--hub-pressable-bg-hover": "var(--expo-theme-background-hover, ButtonFace)",
} as CSSProperties;

const PLAYING_DOT_STYLE: CSSProperties = {
  position: "absolute",
  top: 1,
  right: 1,
  width: 6,
  height: 6,
  borderRadius: TOKENS.radiusFull,
  backgroundColor: TOKENS.info.icon,
  pointerEvents: "none",
};

const SLIDER_STYLE: CSSProperties = {
  width: 72,
  height: 16,
  margin: 0,
  cursor: "pointer",
  accentColor: TOKENS.info.icon,
};

const DISABLED_SLIDER_STYLE: CSSProperties = {
  ...SLIDER_STYLE,
  cursor: "not-allowed",
  opacity: TOKENS.disabledOpacity,
};

// The controls sit inside device views that turn pointer, key, wheel and paste events into
// device input or focus changes. None of those may see the controls' own events.
const stop = (event: SyntheticEvent) => event.stopPropagation();
const ISOLATE_EVENTS = {
  onPointerDown: stop,
  onPointerMove: stop,
  onPointerUp: stop,
  onPointerCancel: stop,
  onClick: stop,
  onDoubleClick: stop,
  onContextMenu: stop,
  onKeyDown: stop,
  onKeyUp: stop,
  onWheel: stop,
  onPaste: stop,
};

function SpeakerIcon({ silent, volume }: { silent: boolean; volume: number }) {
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
      {silent ? (
        <path d="M22 9l-6 6M16 9l6 6" />
      ) : (
        <>
          <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
          {volume >= 0.5 && <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />}
        </>
      )}
    </svg>
  );
}

// @ref LLP 0032#browser-playback — a mute button and a volume slider, shown only while audio is available
/** The device audio mute button, volume slider, and "device is playing sound" sign. */
export function AudioControls({
  audio,
  placement = "overlay",
  preserveKeyboardFocus = false,
}: AudioControlsProps) {
  if (!audio.available) return null;
  const { muted, volume, playingSound, toggleMute, setVolume, volumeSupported } = audio;
  const percent = Math.round(volume * 100);
  const signalSound = muted && playingSound;
  const label = muted
    ? signalSound
      ? "Unmute device audio (the device is playing sound)"
      : "Unmute device audio"
    : "Mute device audio";

  return (
    <div
      role="group"
      aria-label="Device audio"
      data-testid="device-audio-controls"
      data-audio-controls="true"
      data-audio-placement={placement}
      data-audio-muted={muted ? "true" : "false"}
      data-audio-playing={signalSound ? "true" : "false"}
      style={{
        ...CONTAINER_STYLE,
        ...PLACEMENT_STYLE[placement],
        ...(signalSound ? { borderColor: TOKENS.info.border } : {}),
      }}
      {...ISOLATE_EVENTS}
    >
      <button
        type="button"
        className="hub-pressable"
        aria-label={label}
        title={label}
        data-testid="device-audio-mute-button"
        style={signalSound ? { ...MUTE_BUTTON_STYLE, color: TOKENS.info.icon } : MUTE_BUTTON_STYLE}
        onMouseDown={preserveKeyboardFocus ? (event) => event.preventDefault() : undefined}
        onClick={toggleMute}
      >
        <SpeakerIcon silent={muted || volume === 0} volume={volume} />
        {signalSound && (
          <span
            data-testid="device-audio-playing-indicator"
            aria-hidden="true"
            style={PLAYING_DOT_STYLE}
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
        aria-valuetext={`${percent}%`}
        title={volumeSupported ? `Volume ${percent}%` : "This browser cannot change the volume"}
        data-testid="device-audio-volume-slider"
        style={volumeSupported ? SLIDER_STYLE : DISABLED_SLIDER_STYLE}
        onChange={(event) => setVolume(Number(event.target.value))}
      />
    </div>
  );
}

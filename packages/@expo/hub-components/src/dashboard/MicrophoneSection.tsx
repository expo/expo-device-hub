import { type DragEvent, type KeyboardEvent, useRef, useState } from "react";

import {
  type DeviceBrowserMicrophoneState,
  type DeviceClient,
  type DeviceMicrophoneStatus,
  type DeviceMicrophoneStreamState,
} from "@expo/hub-client";
import {
  Button,
  PRESSABLE_CLASS,
  StatusDot,
  type StatusDotProps,
  bg,
  border,
  opacity,
  pressableStyle,
  radius,
  text,
  textSize,
  truncate,
} from "../primitives";
import { CollapsibleSection } from "./CollapsibleSection";
import { SectionNote } from "./SectionNote";
import { SidebarRow } from "./SidebarRow";
import { SidebarSwitch } from "./SidebarSwitch";

const CLOSING_NOTE =
  "Audio files play when an app records. Browser microphone audio is transmitted continuously until stopped. Host microphones are never used.";
const DROP_HINT = "Drop an audio file here, or click to choose one.";
const UNAVAILABLE_NOTE = "Not available for this device at the moment.";

const STATUS_DOT_SIZE = 6;
const STATUS_GAP = 8;

/** `m:ss` (or `h:mm:ss` at >= 1 hour), guarding non-finite/non-positive inputs. */
function formatClock(ms: number) {
  if (!Number.isFinite(ms) || ms <= 0) return "0:00";
  const seconds = Math.floor(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rem = seconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
  }
  return `${minutes}:${String(rem).padStart(2, "0")}`;
}

/**
 * The app receives the source only while the audio call streams. Before that, no app records.
 * `paused`: the call stays open, but the app stopped recording, so no audio flows.
 */
function callHint(stream: DeviceMicrophoneStreamState) {
  if (stream === "streaming") return "Streaming";
  if (stream === "paused") return "Paused: no app is recording";
  return "Waiting for recording";
}

type MicrophoneSummary = {
  tone: StatusDotProps["tone"];
  pulse: boolean;
  label: string;
  /** The position in an audio file and its length. */
  clock?: string;
  hint?: string;
};

/**
 * What the microphone plays now. Capture from this browser comes first: the client knows
 * about it before the backend reports the stream as its source.
 */
function summarize(
  microphone: DeviceMicrophoneStatus,
  browser: DeviceBrowserMicrophoneState,
): MicrophoneSummary {
  const { source, stream } = microphone;
  if (browser === "requesting") {
    return { tone: "info", pulse: true, label: "Requesting browser microphone…" };
  }
  if (browser === "streaming") {
    return {
      tone: "success",
      pulse: true,
      label: "Browser microphone live",
      hint: stream === "streaming" ? "Streaming" : "Waiting for an app to record",
    };
  }
  if (source.kind === "stream") {
    // Another tab or client sends this stream.
    return { tone: "info", pulse: true, label: source.label, hint: callHint(stream) };
  }
  if (source.kind === "audio") {
    const playing = stream === "streaming" && !source.finished;
    return {
      tone: playing ? "success" : "info",
      pulse: playing,
      label: source.label,
      clock: `${formatClock(source.positionMs)} / ${formatClock(source.durationMs)}`,
      hint: source.finished ? "Finished" : stream === "idle" ? "Ready" : callHint(stream),
    };
  }
  return { tone: "neutral", pulse: false, label: "Silence (off)" };
}

/**
 * Audio for an Android emulator's microphone: an audio file, or the microphone of this
 * browser. It never offers a microphone of the host.
 */
export function MicrophoneSection({
  client,
  defaultOpen = false,
  unavailableNote,
}: {
  client: DeviceClient;
  /** Whether the section is initially expanded. */
  defaultOpen?: boolean;
  /** Shown when the device does not currently offer microphone injection. */
  unavailableNote?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const microphone = client.microphone;

  return (
    <CollapsibleSection title="Microphone" open={open} onOpenChange={setOpen}>
      {unavailableNote ? (
        <SectionNote>{unavailableNote}</SectionNote>
      ) : microphone === null ? (
        <SectionNote>Reading microphone…</SectionNote>
      ) : !microphone.supported ? (
        <SectionNote>{UNAVAILABLE_NOTE}</SectionNote>
      ) : (
        <MicrophoneControls client={client} microphone={microphone} />
      )}
    </CollapsibleSection>
  );
}

/** The controls of a microphone whose status the client has read. */
function MicrophoneControls({
  client,
  microphone,
}: {
  client: DeviceClient;
  microphone: DeviceMicrophoneStatus;
}) {
  const input = useRef<HTMLInputElement | null>(null);
  const openPicker = () => input.current?.click();
  const { source } = microphone;
  const pending = client.microphonePending;
  const browser = client.browserMicrophoneState;
  const summary = summarize(microphone, browser);
  const error = client.microphoneError ?? microphone.lastError;
  // Hide clip controls while browser capture is requesting or streaming, even before the first
  // backend status frame replaces the clip source, so Play/Loop/Clear cannot 409 or cancel capture.
  const clip = browser === "idle" && source.kind === "audio" ? source : null;
  const replay = clip !== null && (clip.finished || clip.positionMs > 0);

  // A file plays once by default: a recording app then hears it from its start to its end.
  const play = (file: File) => client.setMicrophoneAudio(file, { loop: false, label: file.name });

  // The drop handlers stay while a change is pending: without them, the browser leaves the
  // dashboard to open a dropped file.
  const dropHandlers = {
    onDragOver: (event: DragEvent<HTMLDivElement>) => event.preventDefault(),
    onDrop: (event: DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      const file = event.dataTransfer.files[0];
      if (file && !pending) play(file);
    },
  };
  const pickerHandlers = pending
    ? {}
    : {
        onClick: openPicker,
        onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          openPicker();
        },
      };

  return (
    <>
      <div style={{ padding: "0 0 12px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: STATUS_GAP }}>
          <StatusDot tone={summary.tone} pulse={summary.pulse} size={STATUS_DOT_SIZE} />
          <span
            // A long file name is cut short, so the full name is in the tooltip.
            title={summary.label}
            style={{
              ...textSize.sm,
              ...truncate,
              minWidth: 0,
              fontWeight: 500,
              color: text.secondary,
            }}
          >
            {summary.label}
          </span>
        </div>
        {(summary.clock || summary.hint) && (
          <div
            style={{
              ...textSize.xs,
              display: "flex",
              gap: STATUS_GAP,
              // Under the label, past the dot.
              paddingLeft: STATUS_DOT_SIZE + STATUS_GAP,
              color: text.tertiary,
            }}
          >
            {summary.clock && (
              <span style={{ fontVariantNumeric: "tabular-nums" }}>{summary.clock}</span>
            )}
            {summary.hint && <span>{summary.hint}</span>}
          </div>
        )}
      </div>

      <div
        role="button"
        tabIndex={pending ? -1 : 0}
        aria-disabled={pending || undefined}
        {...dropHandlers}
        {...pickerHandlers}
        // The class gives the surface the hover fill and the keyboard focus ring.
        className={PRESSABLE_CLASS}
        style={{
          ...pressableStyle({ background: bg.subtle, hoverBackground: bg.element, pressScale: 1 }),
          ...textSize.xs,
          boxSizing: "border-box",
          width: "100%",
          padding: "16px 12px",
          border: `1px dashed ${border.default}`,
          borderRadius: radius.md,
          color: text.tertiary,
          textAlign: "center",
          cursor: pending ? "default" : "pointer",
          opacity: pending ? opacity.disabled : 1,
        }}
      >
        {DROP_HINT}
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, padding: "8px 0 0" }}>
        <Button theme="secondary" size="xs" disabled={pending} onClick={openPicker}>
          Choose audio…
        </Button>
        {clip && (
          <>
            <Button
              theme="secondary"
              size="xs"
              disabled={pending}
              aria-label={replay ? "Replay audio from start" : "Play audio from start"}
              onClick={() => client.replayMicrophoneAudio()}
            >
              {replay ? "Replay" : "Play"}
            </Button>
            <Button
              theme="tertiary"
              size="xs"
              disabled={pending}
              onClick={() => client.clearMicrophoneAudio()}
            >
              Clear
            </Button>
          </>
        )}
      </div>
      {clip && (
        <SidebarRow label="Loop">
          <SidebarSwitch
            label="Loop"
            checked={clip.loop}
            disabled={pending}
            onChange={(checked) => client.setMicrophoneLoop(checked)}
          />
        </SidebarRow>
      )}

      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, padding: "12px 0" }}>
        {browser === "idle" ? (
          <>
            <Button
              theme="secondary"
              size="xs"
              disabled={pending}
              onClick={() => client.startBrowserMicrophone()}
            >
              Use browser mic
            </Button>
            {source.kind === "stream" && (
              <Button
                theme="tertiary"
                size="xs"
                disabled={pending}
                onClick={() => client.clearMicrophoneAudio()}
              >
                Clear
              </Button>
            )}
          </>
        ) : (
          // Stopping releases this browser's microphone, so a pending change does not lock it.
          <Button
            theme="secondary-destructive"
            size="xs"
            onClick={() => client.stopBrowserMicrophone()}
          >
            {browser === "requesting" ? "Cancel" : "Stop browser mic"}
          </Button>
        )}
      </div>

      {pending && <SectionNote role="status">Updating microphone…</SectionNote>}
      {error && <SectionNote role="alert">{error}</SectionNote>}
      <SectionNote>{CLOSING_NOTE}</SectionNote>
      <input
        ref={input}
        type="file"
        accept="audio/*"
        disabled={pending}
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) play(file);
          event.target.value = "";
        }}
        style={{ display: "none" }}
      />
    </>
  );
}

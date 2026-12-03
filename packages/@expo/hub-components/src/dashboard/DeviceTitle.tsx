import { Content, Portal, Root, Trigger } from "@radix-ui/react-popover";
import { type CSSProperties, type ReactNode, useEffect, useId, useState } from "react";

import { type ConnectionStatus, type DeviceScreenRecordingStatus } from "@expo/hub-client";
import {
  bg,
  border,
  Button,
  BUTTON_HEIGHTS,
  type ButtonSize,
  font,
  heading,
  LOADING_LABEL,
  layer,
  motion,
  radius,
  shadow,
  SmallChevronDownIcon,
  text,
  textSize,
  StatusDot,
  tone,
  type Tone,
  truncate,
  usePrefersReducedMotion,
} from "../primitives";
import { type Device } from "./data";

export type DeviceTitleProps = {
  device: Pick<Device, "id" | "name">;
  status: ConnectionStatus;
  recording?: DeviceScreenRecordingStatus | null;
  /**
   * The emulator renders on the CPU although the host has a usable GPU. While
   * the stream is live, the status shows a warning that opens its details.
   */
  renderingOnCpu?: boolean;
};

const RECORDING_LABELS: Record<DeviceScreenRecordingStatus, string> = {
  unknown: "Checking recording status",
  waiting: "Starting recording",
  recording: "Recording",
  finalizing: "Finishing recording",
  complete: "Recording complete",
  failed: "Recording failed",
};

// Only the live state colors its label; the other labels stay secondary beside a colored dot.
// The dot of a status that is in progress pulses, as on the website; a status that ended is still.
type StatusAppearance = { label: string; tone: Tone; labelColor: string; pulse: boolean };

const STATUS_APPEARANCE: Record<ConnectionStatus, StatusAppearance> = {
  idle: { label: "Offline", tone: "danger", labelColor: text.secondary, pulse: false },
  // The screen's first load, the same label as its loading stage.
  connecting: { label: LOADING_LABEL, tone: "warning", labelColor: text.secondary, pulse: true },
  reconnecting: { label: "Reconnecting", tone: "warning", labelColor: text.secondary, pulse: true },
  streaming: { label: "Live", tone: "success", labelColor: tone.success.text, pulse: true },
  error: { label: "Error", tone: "danger", labelColor: text.secondary, pulse: false },
};

/** Diameter of the status dot without its ring: the website's `LiveIndicator` is 8px with it. */
const STATUS_DOT_SIZE = 4;

/**
 * Live, but rendered on the CPU. The label stays "Live" and the dot does not
 * pulse, so it reads apart from the amber Loading and Reconnecting states; the
 * label and the chevron are the cues besides the color.
 */
const CPU_RENDERING_APPEARANCE: StatusAppearance = {
  label: "Live",
  tone: "warning",
  labelColor: tone.warning.text,
  pulse: false,
};

export const CPU_RENDERING_STATUS_LABEL = "Live, rendering on the CPU. Show details";
export const CPU_RENDERING_TITLE = "Rendering on the CPU";
export const CPU_RENDERING_TEXT =
  "This emulator renders on the CPU, so the stream is usually slow: 15 to 30 FPS. Where available, enable hardware GPU rendering in its settings or launch options on the host machine, then restart it. The Hub preserves saved settings and GPU overrides; restarting alone does not switch Software mode. Performance also depends on host load and, for remote devices, network conditions.";

const DEVICE_TITLE_SIZE: ButtonSize = "xs";
/** Rendered height of the title pill, for layouts that reserve room above the frame. */
export const DEVICE_TITLE_HEIGHT = BUTTON_HEIGHTS[DEVICE_TITLE_SIZE];

const PILL_STYLE: CSSProperties = {
  maxWidth: "min(100%, 320px)",
  minWidth: 0,
  flexShrink: 0,
  boxSizing: "border-box",
  fontSize: textSize.sm.fontSize,
  fontWeight: 500,
  // Sits on the gray stream canvas, so it takes the sidebar surface color.
  backgroundColor: bg.default,
};

/** Half of the 6px gap between the pill's items, on each side of the split. */
const SPLIT_INSET = 3;
const PILL_INSET = 12;

/** One part of the split pill: the pill draws the border and the surface. */
const SEGMENT_STYLE: CSSProperties = {
  height: "100%",
  gap: 6,
  borderWidth: 0,
  borderRadius: radius.full,
  fontSize: textSize.sm.fontSize,
  fontWeight: 500,
  backgroundColor: "transparent",
};

/** Compact stream-status pill that toggles between a device's name and identifier. */
export function DeviceTitle({
  device,
  status,
  recording = null,
  renderingOnCpu = false,
}: DeviceTitleProps) {
  const [revealedId, setRevealedId] = useState<string | null>(null);
  const showingId = revealedId === device.id;
  const label = showingId ? device.id : device.name;
  const toggleId = () => setRevealedId(showingId ? null : device.id);

  const name = (
    <span
      title={label}
      style={{
        display: "block",
        flex: "1 1 auto",
        minWidth: 0,
        ...truncate,
        fontFamily: showingId ? font.mono : font.sans,
      }}
    >
      {label}
    </span>
  );
  const recordingLabel = recording && (
    <span
      role="status"
      style={{
        flexShrink: 0,
        color:
          recording === "recording" || recording === "failed" ? tone.danger.text : text.secondary,
      }}
    >
      {RECORDING_LABELS[recording]}
    </span>
  );

  return (
    <TitlePill
      name={name}
      onToggleId={toggleId}
      recordingLabel={recordingLabel}
      status={status}
      cpuWarning={status === "streaming" && renderingOnCpu}
    />
  );
}

/**
 * Keep the name button mounted as the renderer probe updates. A CPU warning
 * adds a second button for the status that opens a non-modal popover.
 * Radix's trigger gives it `aria-haspopup`, `aria-expanded` and `aria-controls`;
 * Escape and a click outside close the popover, and Escape returns the focus.
 */
// @ref LLP 0024#warning — the status pill carries the warning; a recommendation only
function TitlePill({
  name,
  onToggleId,
  recordingLabel,
  status,
  cpuWarning,
}: {
  name: ReactNode;
  onToggleId: () => void;
  recordingLabel: ReactNode;
  status: ConnectionStatus;
  cpuWarning: boolean;
}) {
  const [open, setOpen] = useState(false);
  const titleId = useId();
  const descriptionId = useId();
  const reducedMotion = usePrefersReducedMotion();
  const appearance = STATUS_APPEARANCE[status];
  useEffect(() => {
    if (!cpuWarning) setOpen(false);
  }, [cpuWarning]);
  return (
    <Root open={cpuWarning && open} onOpenChange={setOpen} modal={false}>
      <div
        style={{
          ...PILL_STYLE,
          position: "relative",
          display: "inline-flex",
          alignItems: "center",
          height: DEVICE_TITLE_HEIGHT,
          border: `0.5px solid ${border.default}`,
          borderRadius: radius.full,
        }}
      >
        <Button
          theme="tertiary"
          size={DEVICE_TITLE_SIZE}
          onClick={onToggleId}
          leftSlot={name}
          rightSlot={
            !cpuWarning && (
              <>
                <StatusDot
                  tone={appearance.tone}
                  size={STATUS_DOT_SIZE}
                  ring
                  pulse={appearance.pulse}
                />
                <StatusLabel appearance={appearance} />
                {recordingLabel}
              </>
            )
          }
          style={{
            ...SEGMENT_STYLE,
            flex: "0 1 auto",
            minWidth: 0,
            paddingInline: cpuWarning ? `${PILL_INSET}px ${SPLIT_INSET}px` : PILL_INSET,
          }}
        />
        {cpuWarning && (
          <Trigger asChild>
            <Button
              theme="tertiary"
              size={DEVICE_TITLE_SIZE}
              aria-label={CPU_RENDERING_STATUS_LABEL}
              rightSlot={
                <>
                  <StatusDot
                    tone={CPU_RENDERING_APPEARANCE.tone}
                    size={STATUS_DOT_SIZE}
                    ring
                    pulse={false}
                  />
                  <StatusLabel appearance={CPU_RENDERING_APPEARANCE} />
                  <SmallChevronDownIcon
                    color={tone[CPU_RENDERING_APPEARANCE.tone].icon}
                    style={{
                      flexShrink: 0,
                      // Points up while the details are open.
                      transform: open ? "rotate(180deg)" : "rotate(0deg)",
                      transition: reducedMotion
                        ? undefined
                        : `transform ${motion.fast} ${motion.ease}`,
                    }}
                  />
                </>
              }
              style={{
                ...SEGMENT_STYLE,
                flexShrink: 0,
                paddingInline: `${SPLIT_INSET}px ${recordingLabel ? SPLIT_INSET : PILL_INSET}px`,
              }}
            />
          </Trigger>
        )}
        {cpuWarning && recordingLabel && (
          <span style={{ display: "flex", paddingInline: `${SPLIT_INSET}px ${PILL_INSET}px` }}>
            {recordingLabel}
          </span>
        )}
        {/* Mounted only while open: there is no exit animation to wait for. */}
        {cpuWarning && open && (
          <Portal>
            <Content
              align="end"
              sideOffset={8}
              collisionPadding={16}
              hideWhenDetached
              aria-labelledby={titleId}
              aria-describedby={descriptionId}
              style={{
                zIndex: layer.popover,
                display: "flex",
                flexDirection: "column",
                gap: 4,
                width: 280,
                maxWidth: "min(calc(100vw - 32px), var(--radix-popover-content-available-width))",
                maxHeight: "var(--radix-popover-content-available-height)",
                overflowY: "auto",
                boxSizing: "border-box",
                padding: "12px 16px",
                border: `1px solid ${border.default}`,
                borderRadius: radius.lg,
                boxShadow: shadow.md,
                backgroundColor: bg.default,
                textAlign: "left",
                whiteSpace: "normal",
                outline: "none",
              }}
            >
              <h2 id={titleId} style={{ ...heading.sm, margin: 0, color: text.default }}>
                {CPU_RENDERING_TITLE}
              </h2>
              <p
                id={descriptionId}
                style={{ ...textSize.xs, fontWeight: 400, margin: 0, color: text.secondary }}
              >
                {CPU_RENDERING_TEXT}
              </p>
            </Content>
          </Portal>
        )}
      </div>
    </Root>
  );
}

function StatusLabel({ appearance }: { appearance: StatusAppearance }) {
  return (
    <span aria-live="polite" style={{ flexShrink: 0, color: appearance.labelColor }}>
      <span key={appearance.label} className="hub-status-label" style={{ display: "inline-block" }}>
        {appearance.label}
      </span>
    </span>
  );
}

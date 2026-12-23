import type { StreamPhase } from "../simulator/stream-phase";

const PHASE_COLOR: Record<StreamPhase, string> = {
  connecting: "#8e8e93",
  live: "#4ade80",
  reconnecting: "#fbbf24",
  failed: "#f87171",
};

const PHASE_LABEL: Record<StreamPhase, string> = {
  connecting: "connecting",
  live: "live",
  reconnecting: "reconnecting",
  failed: "disconnected",
};

export function StreamStatusPill({
  phase,
  inputUnavailable = false,
  keyboardUnavailable = false,
}: {
  phase: StreamPhase;
  inputUnavailable?: boolean;
  keyboardUnavailable?: boolean;
}) {
  const color = inputUnavailable || keyboardUnavailable ? "#fbbf24" : PHASE_COLOR[phase];
  const label = inputUnavailable
    ? "input unavailable"
    : keyboardUnavailable
      ? "keyboard unavailable"
      : PHASE_LABEL[phase];

  return (
    <span
      data-testid="stream-status-pill"
      title={
        inputUnavailable
          ? "Touch and keyboard input are unavailable. Restart serve-sim to retry."
          : keyboardUnavailable
            ? "Touch input remains available. Restart serve-sim to retry keyboard input."
            : undefined
      }
      className="inline-flex items-center gap-[5px] text-[12px] font-mono font-medium leading-none whitespace-nowrap"
      style={{ color }}
      aria-live="polite"
    >
      <span
        aria-hidden="true"
        className="size-1.5 rounded-full [transition:background_0.18s_ease]"
        style={{ background: color }}
      />
      {label}
    </span>
  );
}

import type { MicPillState } from "../utils/mic";

const PILL_LABELS: Record<MicPillState, string> = {
  ready: "Ready",
  armed: "Armed",
  active: "Active",
  disconnected: "Disconnected",
  error: "Error",
};

export function MicStatusPill({ state }: { state: MicPillState }) {
  const dotClass =
    state === "active"
      ? "size-1.5 rounded-full bg-success-emerald [box-shadow:0_0_6px_rgba(74,222,128,0.7)]"
      : state === "armed"
        ? "size-1.5 rounded-full bg-warning [box-shadow:0_0_6px_rgba(251,191,36,0.55)]"
        : state === "disconnected" || state === "error"
          ? "size-1.5 rounded-full bg-danger-soft [box-shadow:0_0_6px_rgba(248,113,113,0.55)]"
          : null;
  return (
    <span
      className="text-[11px] text-white/55 font-mono inline-flex items-center gap-1.5 justify-self-end leading-none"
      data-mic-pill-state={state}
    >
      {dotClass && <span className={dotClass} />}
      {PILL_LABELS[state]}
    </span>
  );
}

export interface MicSourcePreviewProps {
  mode: "silence" | "file" | "browser" | "uploading";
  fileName: string | null;
  micName: string | null;
}

export function MicSourcePreview({ mode, fileName, micName }: MicSourcePreviewProps) {
  if (mode === "uploading") {
    return <span className="text-[11px] text-white/55">Uploading…</span>;
  }
  if (mode === "file" || mode === "browser") {
    return (
      <>
        <div className="shrink-0 text-[9px] tracking-[0.1em] uppercase text-white/55 bg-white/[0.06] border border-white/8 px-[7px] py-[2px] rounded-full">
          {mode === "browser" ? "Browser" : "Audio"}
        </div>
        <span className="flex-1 min-w-0 truncate text-[12px] text-white/90 font-mono">
          {(mode === "browser" ? micName : fileName) ?? ""}
        </span>
      </>
    );
  }
  return <span className="text-[12px] text-white/85 font-medium">Select or drop audio</span>;
}

export function MicInlineBanner({ kind, message }: { kind: "error" | "warning"; message: string }) {
  const classes =
    kind === "warning"
      ? "bg-warning/10 border border-warning/25 text-warning-soft text-[11px] px-2 py-1.5 rounded-md break-words"
      : "bg-danger/10 border border-danger/20 text-danger-soft text-[11px] px-2 py-1.5 rounded-md break-words";
  return (
    <div
      className={classes}
      data-mic-banner-kind={kind}
      role={kind === "error" ? "alert" : "status"}
    >
      {message}
    </div>
  );
}

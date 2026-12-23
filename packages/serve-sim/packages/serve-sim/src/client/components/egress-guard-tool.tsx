import { useCallback, useEffect, useRef, useState } from "react";
import type { EgressControlStatus } from "../../egress";
import { runHostAction } from "../../socket/client-control";
import { CollapsibleSection } from "./collapsible-section";
import { SettingSwitch } from "./setting-switch";

async function requestEgress(
  action: "egress.status" | "egress.set",
  udid: string,
  enabled?: boolean,
): Promise<EgressControlStatus> {
  const result = await runHostAction(action, enabled === undefined ? { udid } : { udid, enabled });
  if (result.exitCode !== 0) throw new Error(result.stderr || "Could not update egress controls.");
  const status = JSON.parse(result.stdout) as EgressControlStatus;
  if (
    status?.available === false ||
    (status?.available === true && typeof status.enabled === "boolean")
  )
    return status;
  throw new Error("Could not read egress controls.");
}

export function EgressGuardControls({
  status,
  busy,
  applying,
  error,
  onChange,
}: {
  status: EgressControlStatus | null;
  busy: boolean;
  applying: boolean;
  error: string | null;
  onChange: (enabled: boolean) => void;
}) {
  return (
    <>
      <div className="flex items-center justify-between gap-3 text-xs text-white/90">
        <span>Block new external connections</span>
        <SettingSwitch
          label="Block new external connections"
          checked={status?.available === true && status.enabled}
          disabled={busy || status?.available !== true}
          onChange={onChange}
        />
      </div>
      <p className="text-[11px] leading-relaxed text-white/50">
        {status?.available === false
          ? "Egress controls are not available for this session."
          : !status
            ? error
              ? "Egress controls could not be read."
              : "Checking egress controls…"
            : "Existing connections stay open. Loopback connections are allowed."}
      </p>
      {applying && (
        <p role="status" className="text-[11px] text-white/50">
          Applying policy…
        </p>
      )}
      {error && (
        <p role="alert" className="text-[11px] text-red-300">
          {error}
        </p>
      )}
    </>
  );
}

export function EgressGuardTool({ udid }: { udid: string }) {
  const [open, setOpen] = useState<boolean>();
  const [status, setStatus] = useState<EgressControlStatus | null>(null);
  const [operation, setOperation] = useState<"read" | "write" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(false);
  const pending = useRef(false);

  const refresh = useCallback(async () => {
    if (pending.current) return;
    pending.current = true;
    setOperation("read");
    try {
      const next = await requestEgress("egress.status", udid);
      if (mounted.current) {
        setStatus(next);
        setError(null);
      }
    } catch (cause) {
      if (mounted.current) {
        setStatus(null);
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      pending.current = false;
      if (mounted.current) setOperation(null);
    }
  }, [udid]);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => {
      mounted.current = false;
    };
  }, [refresh]);

  const expanded = open ?? (status?.available === true || error !== null);
  useEffect(() => {
    if (!expanded || typeof window === "undefined") return;
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [expanded, refresh]);

  async function change(enabled: boolean) {
    if (pending.current || status?.available !== true) return;
    pending.current = true;
    setOperation("write");
    setError(null);
    try {
      await requestEgress("egress.set", udid, enabled);
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      // Failure can publish blocking cleanup. Always read the actual policy back.
      if (mounted.current) {
        try {
          const next = await requestEgress("egress.status", udid);
          if (mounted.current) setStatus(next);
        } catch (cause) {
          if (mounted.current) {
            setStatus(null);
            setError(cause instanceof Error ? cause.message : String(cause));
          }
        }
      }
      pending.current = false;
      if (mounted.current) setOperation(null);
    }
  }

  return (
    <CollapsibleSection
      open={expanded}
      onOpenChange={(next) => {
        if (next === expanded) return;
        setOpen(next);
        if (next) void refresh();
      }}
      summaryClassName="grid [grid-template-columns:auto_1fr_auto] items-center gap-2 text-left"
      summary={
        <>
          <span className="text-[11px] font-semibold text-white/50 uppercase tracking-[0.08em] leading-none">
            Egress guard
          </span>
          <span />
        </>
      }
    >
      <EgressGuardControls
        status={status}
        busy={operation !== null}
        applying={operation === "write"}
        error={error}
        onChange={(enabled) => void change(enabled)}
      />
      {error && !status && (
        <button
          type="button"
          disabled={operation !== null}
          onClick={() => void refresh()}
          className="self-start rounded px-1.5 py-0.5 text-[11px] text-white/60 hover:bg-white/10 disabled:opacity-50"
        >
          Retry
        </button>
      )}
    </CollapsibleSection>
  );
}

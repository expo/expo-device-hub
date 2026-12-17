import { useEffect, useRef } from "react";
import { toast as sonnerToast } from "sonner";

import {
  browserMayAllowMicrophone,
  takeFrameMicrophonePermissionGrant,
  type BrowserMicrophoneFrameGrant,
} from "@expo/hub-client";
import { MicrophoneIcon, bg, radius, text, textSize, tone } from "../primitives";
import { CLIPBOARD_TOASTER_ID } from "./ClipboardToast";
import { TOAST_PILL_STYLE } from "./ScreenshotToast";

export const MICROPHONE_FRAME_GRANT_TEXT: Record<BrowserMicrophoneFrameGrant, string> = {
  allowed: "Microphone enabled for this preview. Click Use browser mic again.",
  unknown: "Click Use browser mic again.",
};

const TOAST_ID = "hub-microphone-frame-grant";
// Long enough to read after the frame reloads, short enough to leave the screen clear.
const DISMISS_MS = 5000;
let lastToast = 0;

export type MicrophoneFrameGrantToastDeps = {
  takeGrant?: () => BrowserMicrophoneFrameGrant | null;
  mayAllow?: () => Promise<boolean>;
  /** Dismisses an active grant toast (for example once the user starts browser mic capture). */
  dismiss?: boolean;
};

/**
 * When a host embeds the dashboard in an iframe and reloads it to add `allow="microphone"`,
 * the earlier click stored a sessionStorage marker. After the reload, show a brief notice
 * over the device so the user knows to click "Use browser mic" again (browsers require a
 * fresh user gesture for `getUserMedia`).
 */
// @ref LLP 0010#framed-previews — reload after frame permission grant leaves a marker for one prompt
export function useMicrophoneFrameGrantToast(
  enabled: boolean,
  deps?: MicrophoneFrameGrantToastDeps,
): void {
  const latestDeps = useRef(deps);
  latestDeps.current = deps;
  const shown = useRef<string | null>(null);
  // Only check the reload marker once per mount so switching devices (toggling `enabled`
  // false -> true without a reload) never consumes a fresh marker written during this load.
  const checkedRef = useRef(false);
  const dismiss = Boolean(deps?.dismiss);
  const dismissRef = useRef(dismiss);
  dismissRef.current = dismiss;

  useEffect(() => {
    if (!dismiss || shown.current === null) return;
    sonnerToast.dismiss(shown.current);
    shown.current = null;
  }, [dismiss]);

  useEffect(() => {
    if (!enabled || checkedRef.current) return;
    let cancelled = false;
    // Defer past the initial commit so `<ClipboardToaster />` is listening before Sonner
    // receives the toast, and so StrictMode's throwaway mount does not consume the marker.
    const timer = setTimeout(() => {
      if (cancelled) return;
      checkedRef.current = true;
      const takeGrant = latestDeps.current?.takeGrant ?? takeFrameMicrophonePermissionGrant;
      const mayAllow = latestDeps.current?.mayAllow ?? browserMayAllowMicrophone;
      const grant = takeGrant();
      if (!grant || dismissRef.current) return;
      void Promise.resolve()
        .then(() => mayAllow())
        .then((allowed) => {
          if (cancelled || !allowed || dismissRef.current) return;
          if (shown.current !== null) sonnerToast.dismiss(shown.current);
          shown.current = `${TOAST_ID}-${++lastToast}`;
          sonnerToast.custom(() => <MicrophoneFrameGrantToast grant={grant} />, {
            id: shown.current,
            toasterId: CLIPBOARD_TOASTER_ID,
            duration: DISMISS_MS,
          });
        })
        .catch(() => {});
    }, 0);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      if (shown.current !== null) sonnerToast.dismiss(shown.current);
      shown.current = null;
    };
  }, [enabled]);
}

export function MicrophoneFrameGrantToast({ grant }: { grant: BrowserMicrophoneFrameGrant }) {
  return (
    <div
      data-testid="microphone-frame-grant-toast"
      data-grant={grant}
      role="status"
      style={TOAST_PILL_STYLE}
    >
      <span
        style={{
          width: 36,
          height: 36,
          flexShrink: 0,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          borderRadius: radius.md,
          backgroundColor: bg.element,
          color: tone[grant === "allowed" ? "success" : "info"].icon,
        }}
      >
        <MicrophoneIcon size={18} />
      </span>
      <span
        style={{
          ...textSize.sm,
          minWidth: 0,
          lineHeight: 1.3,
          fontWeight: 600,
          overflowWrap: "anywhere",
          color: text.default,
        }}
      >
        {MICROPHONE_FRAME_GRANT_TEXT[grant]}
      </span>
    </div>
  );
}

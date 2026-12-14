import type { CSSProperties } from "react";

/** Where the audio control renders: this preview's actions row, a full-screen corner, a Duo overlay, or inline. */
export type AudioControlPlacement =
  | { kind: "actions-row"; target: HTMLElement }
  | { kind: "presentation"; target: HTMLElement }
  | { kind: "duo-overlay"; target: HTMLElement }
  | { kind: "inline" };

const BLUR: CSSProperties = { backdropFilter: "blur(12px)", WebkitBackdropFilter: "blur(12px)" };
export const AUDIO_PLACEMENT_STYLES: Partial<Record<AudioControlPlacement["kind"], CSSProperties>> =
  {
    presentation: { position: "fixed", bottom: 12, right: 12, zIndex: 50, ...BLUR },
    "duo-overlay": {
      position: "absolute",
      bottom: 8,
      left: "50%",
      transform: "translateX(-50%)",
      zIndex: 2,
      maxWidth: "calc(100% - 16px)",
      ...BLUR,
    },
    inline: { alignSelf: "center", margin: "6px 0", maxWidth: "calc(100% - 16px)" },
  };

export function resolveAudioControlPlacement(
  anchor: HTMLElement | null,
  portalTarget: HTMLElement | null | undefined,
): AudioControlPlacement {
  const previewRoot = anchor?.closest<HTMLElement>("[data-input-socket-open]") ?? null;
  if (previewRoot) {
    // Scoped to this preview's own toolbar row so multiple SimulatorViews never collide.
    const actionsRow = previewRoot.querySelector<HTMLElement>(
      '[data-simulator-toolbar][aria-label="Simulator actions"]',
    )?.parentElement;
    if (actionsRow) return { kind: "actions-row", target: actionsRow };
    // Full screen and ?embed=1 have no actions row; inline would sit inside the device screen.
    if (typeof document !== "undefined" && document.body) {
      return { kind: "presentation", target: document.body };
    }
  }
  return portalTarget ? { kind: "duo-overlay", target: portalTarget } : { kind: "inline" };
}

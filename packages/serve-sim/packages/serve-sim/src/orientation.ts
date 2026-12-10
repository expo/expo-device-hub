export const CANONICAL_ORIENTATIONS = [
  "portrait",
  "portrait_upside_down",
  "landscape_left",
  "landscape_right",
] as const;

export type CanonicalOrientation = (typeof CANONICAL_ORIENTATIONS)[number];

const ORIENTATION_ALIASES: Readonly<Record<string, CanonicalOrientation>> = {
  portrait: "portrait",
  portrait_upside_down: "portrait_upside_down",
  "portrait-upside-down": "portrait_upside_down",
  pud: "portrait_upside_down",
  landscape: "landscape_left",
  landscape_left: "landscape_left",
  "landscape-left": "landscape_left",
  landscape_right: "landscape_right",
  "landscape-right": "landscape_right",
};

/**
 * Normalize an orientation string (including case-insensitive and shorthand
 * forms like `"Portrait"` or `"Landscape"`) to serve-sim's canonical token.
 */
export function normalizeOrientation(value: string): CanonicalOrientation | null {
  const key = value.trim().toLowerCase();
  return Object.hasOwn(ORIENTATION_ALIASES, key) ? ORIENTATION_ALIASES[key]! : null;
}

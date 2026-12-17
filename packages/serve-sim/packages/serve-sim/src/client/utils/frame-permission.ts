export type FramePermission = "camera" | "microphone" | "clipboard-read";

type PermissionsPolicy = { allowsFeature(feature: string): boolean };
type PolicyDocument = Document & {
  permissionsPolicy?: PermissionsPolicy;
  featurePolicy?: PermissionsPolicy;
};

function framePolicy(): PermissionsPolicy | undefined {
  const doc: PolicyDocument = document;
  return doc.permissionsPolicy ?? doc.featurePolicy;
}

/** True when this page is framed and the embedding page has not granted the permission. */
export function framePolicyBlocks(permission: FramePermission): boolean {
  if (window.parent === window) return false;
  const policy = framePolicy();
  return policy ? !policy.allowsFeature(permission) : false;
}

/**
 * After a failed clipboard read in a frame, true when the browser has `readText` and the frame
 * policy lacks clipboard-read, or the browser has no policy API to check it. Without `readText`,
 * a grant cannot help, so the embedding page would reload the frame for nothing.
 */
export function shouldAskFrameForClipboardRead(): boolean {
  if (window.parent === window) return false;
  if (typeof navigator.clipboard?.readText !== "function") return false;
  const policy = framePolicy();
  return !policy || !policy.allowsFeature("clipboard-read");
}

/**
 * After a refused camera request in a frame, true when the frame policy lacks camera, or the browser
 * has no policy API to check it. Then the refusal can come from the embedding page, not site settings.
 */
export function shouldAskFrameForCamera(): boolean {
  if (window.parent === window) return false;
  const policy = framePolicy();
  return !policy || !policy.allowsFeature("camera");
}

/**
 * After a refused microphone request in a frame, true when the frame policy lacks microphone, or
 * the browser has no policy API to check it. Then the refusal can come from the embedding page,
 * not site settings.
 */
export function shouldAskFrameForMicrophone(): boolean {
  if (window.parent === window) return false;
  const policy = framePolicy();
  return !policy || !policy.allowsFeature("microphone");
}

const REQUESTED_KEY = "serve-sim:frame-permission-requested:";

/**
 * Asks the embedding page, which ignores questions it has answered and reloads this frame when it grants.
 * @ref LLP 0010#framed-previews — why the embedding page, not the preview, grants clipboard-read
 */
export function requestFramePermission(permission: FramePermission): void {
  try {
    window.sessionStorage.setItem(`${REQUESTED_KEY}${permission}`, "1");
  } catch {}
  // The request carries no data, so any target origin is safe.
  window.parent.postMessage({ type: "serve-sim:permission-request", permission }, "*");
}

/**
 * On a later load in the same tab, after this page asked the embedding page for a permission:
 * "allowed" when the frame policy now has it, "unknown" when the browser has no policy API to check it.
 */
export function takeFramePermissionGrant(
  permission: FramePermission,
): "allowed" | "unknown" | null {
  try {
    const key = `${REQUESTED_KEY}${permission}`;
    if (!window.sessionStorage.getItem(key)) return null;
    if (window.parent === window) {
      window.sessionStorage.removeItem(key);
      return null;
    }
    const policy = framePolicy();
    if (policy && !policy.allowsFeature(permission)) return null;
    window.sessionStorage.removeItem(key);
    return policy ? "allowed" : "unknown";
  } catch {
    return null;
  }
}

/** A frame grant does not lift a denial that the browser has recorded for this page. */
export async function browserMayAllow(permission: FramePermission): Promise<boolean> {
  try {
    const status = await navigator.permissions.query({ name: permission as PermissionName });
    return status.state !== "denied";
  } catch {
    return true;
  }
}

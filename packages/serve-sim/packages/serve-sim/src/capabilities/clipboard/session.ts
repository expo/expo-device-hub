import { clipboardCapability } from "./definition";
import { createHostCapabilitySession } from "../runtime/host-session";

export function createClipboardSession(
  enabled = true,
  options: { now?: () => number; openedDevices?: Set<string> } = {},
) {
  return createHostCapabilitySession(clipboardCapability, enabled, options);
}

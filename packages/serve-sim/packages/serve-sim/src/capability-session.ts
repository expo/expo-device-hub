import { isCapabilityEnabled } from "./capabilities/runtime/manager";
import type { createCapabilitySession } from "./capabilities/runtime/session";
import { KEYCHAIN_CAPABILITY } from "./sim-keychain";
import { CLIPBOARD_CAPABILITY } from "./capabilities/clipboard/definition";
/** The capabilities a preview sets up on each device it opens; `capabilities.set` switches them. */
export const SESSION_CAPABILITIES = [CLIPBOARD_CAPABILITY, KEYCHAIN_CAPABILITY] as const;
export type SessionCapability = (typeof SESSION_CAPABILITIES)[number];

/** What host actions reach: the middleware's sessions. */
export interface CapabilityController {
  list(udid: string): { name: SessionCapability; enabled: boolean }[];
  set(udid: string, name: SessionCapability, enabled: boolean): Promise<void>;
  /** False when this server turned the capability off for the device, whoever set it up. */
  allows(udid: string, name: SessionCapability): boolean;
  /** Disabling waits for admitted operations; other devices can still proceed. */
  run<T>(udid: string, name: SessionCapability, operation: () => Promise<T>): Promise<T>;
}

export type CapabilitySession = ReturnType<typeof createCapabilitySession>;

/**
 * A null session is a capability the middleware does not manage: one it leaves `"unmanaged"`, or
 * keychain without its library. It is neither listed nor switched.
 */
export function createCapabilityController(
  sessions: Record<SessionCapability, CapabilitySession | null>,
  onChange: () => void = () => {},
): CapabilityController {
  return {
    // On only where this server allows it and the device has it set up, so a reply never shows a
    // capability on that this server's actions refuse.
    list: (udid) =>
      SESSION_CAPABILITIES.flatMap((name) => {
        const session = sessions[name];
        return session
          ? [
              {
                name,
                enabled: session.allows(udid) && isCapabilityEnabled(udid.toUpperCase(), name),
              },
            ]
          : [];
      }),
    async set(udid, name, enabled) {
      const session = sessions[name];
      if (!session) throw new Error(`This server does not manage ${name}.`);
      // A choice can leave the launch state as it was, so watchers of that state would miss it.
      try {
        await session.setEnabled(udid, enabled);
      } finally {
        onChange();
      }
    },
    allows: (udid, name) => sessions[name]?.allows(udid) ?? true,
    async run<T>(udid: string, name: SessionCapability, operation: () => Promise<T>): Promise<T> {
      const session = sessions[name];
      return session ? await session.run(udid, operation) : await operation();
    },
  };
}

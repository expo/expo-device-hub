import { useEffect, useState } from "react";

import {
  type AppPermissionAction,
  type AppPermissionState,
  type DeviceClient,
} from "@expo/hub-client";
import { Button, Select } from "../primitives";
import { CollapsibleSection } from "./CollapsibleSection";
import { SectionNote } from "./SectionNote";
import { SidebarRow } from "./SidebarRow";

const STATE_LABELS: Record<AppPermissionState, string> = {
  granted: "Granted",
  denied: "Denied",
  limited: "Limited",
  undetermined: "Not asked",
};

const LOCATION_OPTIONS = [
  { value: "grant", label: "While Using" },
  { value: "grant-always", label: "Always" },
  { value: "revoke", label: "Denied" },
] as const;
const LOCATION_GRANTS = { "while-using": "grant", always: "grant-always" } as const;

/** Runtime permissions of the foreground app, with grant, revoke, and reset. */
export function PermissionsSection({
  client,
  defaultOpen = false,
  unavailableNote,
}: {
  client: DeviceClient;
  /** Whether the section is initially expanded. */
  defaultOpen?: boolean;
  unavailableNote?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const {
    permissions,
    permissionsPending,
    permissionsError,
    permissionsCanRetry,
    refreshPermissions,
  } = client;
  const appId = unavailableNote ? null : (client.foregroundApp?.id ?? null);

  // @ref LLP 0013#app-permissions — retry failed reads while the section is visible
  useEffect(() => {
    if (!open || !appId) return;
    refreshPermissions();
    const timer = setInterval(refreshPermissions, 5000);
    window.addEventListener("focus", refreshPermissions);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", refreshPermissions);
    };
  }, [open, appId, refreshPermissions]);

  return (
    <CollapsibleSection title="Permissions" open={open} onOpenChange={setOpen}>
      {unavailableNote ? (
        <SectionNote>{unavailableNote}</SectionNote>
      ) : appId === null ? (
        <SectionNote>No app is in the foreground.</SectionNote>
      ) : permissions === null ? (
        !permissionsError && <SectionNote>Reading permissions…</SectionNote>
      ) : permissions.length === 0 ? (
        <SectionNote>This app declares no runtime permissions.</SectionNote>
      ) : (
        <>
          {client.platform === "ios" && (
            <SectionNote>
              Shows service authorization. Some apps cache status until relaunch. Notifications may
              need the app’s normal request to enable alerts.
            </SectionNote>
          )}
          {permissions.map((permission) => {
            const pending = permissionsPending.has(permission.id);
            return (
              <SidebarRow
                key={permission.id}
                label={permission.label}
                description={pending ? "Updating…" : STATE_LABELS[permission.state]}
              >
                {permission.locationScope !== undefined ? (
                  <Select<AppPermissionAction | "">
                    ariaLabel="Location authorization"
                    value={
                      permission.locationScope
                        ? LOCATION_GRANTS[permission.locationScope]
                        : permission.state === "denied"
                          ? "revoke"
                          : ""
                    }
                    placeholder="Not asked"
                    options={LOCATION_OPTIONS}
                    disabled={pending}
                    onChange={(action) => {
                      if (action) client.setPermission(permission.id, action);
                    }}
                  />
                ) : (
                  <div style={{ display: "flex", gap: 8, flexShrink: 0 }}>
                    <Button
                      theme="secondary"
                      size="xs"
                      disabled={pending || permission.state === "granted"}
                      onClick={() => client.setPermission(permission.id, "grant")}
                    >
                      Grant
                    </Button>
                    <Button
                      theme="tertiary"
                      size="xs"
                      disabled={pending || permission.state === "denied"}
                      onClick={() => client.setPermission(permission.id, "revoke")}
                    >
                      Revoke
                    </Button>
                  </div>
                )}
              </SidebarRow>
            );
          })}
          <div style={{ padding: "4px 0 12px" }}>
            <Button
              theme="tertiary"
              size="xs"
              disabled={permissionsPending.size > 0}
              onClick={client.resetPermissions}
            >
              Reset all
            </Button>
          </div>
        </>
      )}
      {!unavailableNote && permissionsError && (
        <>
          <SectionNote role="alert">{permissionsError}</SectionNote>
          {permissionsCanRetry !== false && (
            <div style={{ padding: "0 0 12px" }}>
              <Button theme="secondary" size="xs" onClick={refreshPermissions}>
                Retry
              </Button>
            </div>
          )}
        </>
      )}
    </CollapsibleSection>
  );
}

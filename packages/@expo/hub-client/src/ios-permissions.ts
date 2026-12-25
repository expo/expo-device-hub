import { asRecord, type PermissionsBackend, readPermissionsAfterWrite } from "./app-permissions";
import { type RunHostAction } from "./exec-ws";
import { type AppPermission } from "./types";

export function parseIosPermissions(payload: unknown): AppPermission[] {
  const data = asRecord(payload);
  const entries = data?.permissions;
  if (
    !Array.isArray(entries) ||
    !entries.every(
      (item) =>
        item &&
        typeof item.id === "string" &&
        typeof item.label === "string" &&
        ["granted", "denied", "limited", "undetermined"].includes(item.state),
    )
  ) {
    throw new Error("Invalid iOS permissions response. Update serve-sim on the host.");
  }
  // @ref LLP 0013#app-permissions — the normalized Location row collapses both grant scopes
  const authorization = data?.location === null ? 0 : asRecord(data?.location)?.Authorization;
  if (authorization !== 0 && authorization !== 1 && authorization !== 2 && authorization !== 4)
    return entries;
  const locationScope = authorization === 4 ? "always" : authorization === 2 ? "while-using" : null;
  return entries.map((entry) => (entry.id === "location" ? { ...entry, locationScope } : entry));
}

// @ref LLP 0013#app-permissions — stable per-host identity preserves reconnect locks without crossing hosts
export function iosPermissionTargetId(
  baseUrl: string | null | undefined,
  udid: string | null,
): string | null {
  return baseUrl && udid ? JSON.stringify([baseUrl, udid]) : null;
}

// @ref LLP 0013#app-permissions — read after writes; never infer state from an ACK
export function iosPermissionsBackend(run: RunHostAction, udid: string): PermissionsBackend {
  async function action(name: string, params: Parameters<RunHostAction>[1]) {
    const result = await run(name, { ...params, udid });
    if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "Permission request failed");
    return result.stdout;
  }
  async function list(bundleId: string) {
    const stdout = await action("permissions.list", { bundleId });
    let payload: unknown;
    try {
      payload = JSON.parse(stdout);
    } catch {
      return parseIosPermissions(null);
    }
    return parseIosPermissions(payload);
  }
  return {
    list,
    async write(bundleId, service, permissionAction) {
      const always = permissionAction === "grant-always";
      if (always && service !== "location") throw new Error("Always applies only to iOS location");
      await action("permissions.set", {
        bundleId,
        service: always ? "location-always" : service,
        action: always ? "grant" : permissionAction,
      });
      return readPermissionsAfterWrite(list, bundleId);
    },
    async reset(bundleId) {
      await action("permissions.resetAll", { bundleId });
      return readPermissionsAfterWrite(list, bundleId);
    },
  };
}

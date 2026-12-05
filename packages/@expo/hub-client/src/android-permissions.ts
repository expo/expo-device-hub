import { deviceApiUrl } from "./android-api-url";
import {
  asRecord,
  errorMessage,
  humanize,
  type PermissionsBackend,
  type PermissionsFetch,
  readPermissions,
  readPermissionsAfterWrite,
} from "./app-permissions";
import { type AppPermission } from "./types";

export function parseAndroidPermissions(payload: unknown): AppPermission[] | null {
  const data = asRecord(payload);
  if (!data || data.ok !== true || !Array.isArray(data.permissions)) return null;
  const permissions: AppPermission[] = [];
  for (const entry of data.permissions) {
    const item = asRecord(entry);
    if (!item || typeof item.name !== "string" || typeof item.granted !== "boolean") return null;
    permissions.push({
      id: item.name,
      label: humanize(item.name),
      state: item.granted ? "granted" : "denied",
    });
  }
  return permissions;
}

const WRITE_PATH = {
  grant: "/api/apps/grant",
  revoke: "/api/apps/revoke",
};

// @ref LLP 0013#app-permissions — allow for the write queue and both ADB calls in a reset
const PERMISSION_REQUEST_TIMEOUT_MS = 60_000;

export function androidPermissionsBackend(
  baseUrl: string,
  device: string | null,
  fetchImpl: PermissionsFetch = fetch,
): PermissionsBackend {
  const list = async (appId: string) => {
    const path = `/api/apps/permissions?packageName=${encodeURIComponent(appId)}`;
    const signal = AbortSignal.timeout(PERMISSION_REQUEST_TIMEOUT_MS);
    const response = await fetchImpl(deviceApiUrl(baseUrl, path, device), {
      cache: "no-store",
      signal,
    });
    return readPermissions(response, parseAndroidPermissions, "Could not read permissions", signal);
  };
  const post = async (path: string, body: Record<string, string>) => {
    const signal = AbortSignal.timeout(PERMISSION_REQUEST_TIMEOUT_MS);
    const response = await fetchImpl(deviceApiUrl(baseUrl, path, device), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    if (response.ok) return;
    const payload: unknown = await response.json().catch(() => null);
    signal.throwIfAborted();
    throw new Error(errorMessage(payload, "Permission update failed"));
  };
  return {
    list,
    write: async (appId, id, action) => {
      if (action === "grant-always") throw new Error("Always applies only to iOS location");
      await post(WRITE_PATH[action], { packageName: appId, permission: id });
      return readPermissionsAfterWrite(list, appId);
    },
    reset: async (appId) => {
      await post("/api/apps/reset-permissions", { packageName: appId });
      return readPermissionsAfterWrite(list, appId);
    },
  };
}

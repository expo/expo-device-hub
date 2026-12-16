import { useCallback, useEffect, useRef, useState } from "react";

import { type SessionFetch } from "./session-token";
import { DEFAULT_DEVICE_STREAM_SETTINGS, sameDeviceStreamSettings } from "./stream-settings";
import { type DeviceStreamEncoderSettings } from "./types";

type StreamSettingsParser = (
  value: unknown,
  fallback: DeviceStreamEncoderSettings,
) => DeviceStreamEncoderSettings | null;

type StreamSettingsPatchBuilder = (
  patch: Partial<DeviceStreamEncoderSettings>,
) => Partial<DeviceStreamEncoderSettings> | null;

interface UseStreamSettingsResourceOptions {
  url: string | null;
  enabled?: boolean;
  initialSettings: DeviceStreamEncoderSettings | null;
  parse: StreamSettingsParser;
  toPatch: StreamSettingsPatchBuilder;
  /** Sends a gated backend's session token; plain `fetch` by default. */
  fetchImpl?: SessionFetch;
}

/** Shared GET/PATCH state machine for serve-sim and serve-emu encoder settings. */
export function useStreamSettingsResource({
  url,
  enabled = true,
  initialSettings,
  parse,
  toPatch,
  fetchImpl = fetch,
}: UseStreamSettingsResourceOptions) {
  const [streamSettings, setStreamSettings] = useState<DeviceStreamEncoderSettings | null>(
    initialSettings,
  );
  const [pending, setPending] = useState<"read" | "write" | null>(null);
  const requestRef = useRef(0);
  const settingsRef = useRef<DeviceStreamEncoderSettings | null>(initialSettings);
  const pendingRef = useRef(false);
  const readControllerRef = useRef<AbortController | null>(null);
  const writeControllerRef = useRef<AbortController | null>(null);

  const requestStreamSettings = useCallback(
    async (clearPendingWhenDone: boolean) => {
      if (!url || readControllerRef.current || writeControllerRef.current) return;
      const request = ++requestRef.current;
      const controller = new AbortController();
      readControllerRef.current = controller;
      try {
        const response = await fetchImpl(url, { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw new Error(`Stream settings request failed (${response.status})`);
        const next = parse(
          await response.json(),
          settingsRef.current ?? DEFAULT_DEVICE_STREAM_SETTINGS,
        );
        if (!next) throw new Error("Stream settings request returned an invalid response");
        if (!controller.signal.aborted && requestRef.current === request) {
          settingsRef.current = next;
          setStreamSettings((current) =>
            sameDeviceStreamSettings(current, next) ? current : next,
          );
        }
      } catch {
        // Keep the last authoritative value. Callers can retry transient reads.
      } finally {
        if (readControllerRef.current === controller) readControllerRef.current = null;
        if (clearPendingWhenDone && !controller.signal.aborted && requestRef.current === request) {
          pendingRef.current = false;
          setPending(null);
        }
      }
    },
    [fetchImpl, parse, url],
  );

  useEffect(() => {
    settingsRef.current = initialSettings;
    setStreamSettings(initialSettings);
    return () => {
      writeControllerRef.current?.abort();
      writeControllerRef.current = null;
    };
  }, [url, fetchImpl, initialSettings]);

  useEffect(() => {
    // A PATCH can replace the encoder. Keep its result for the transport even
    // if the inspector closes, and let its reply supply the current settings.
    if (!writeControllerRef.current) {
      pendingRef.current = enabled && !!url;
      setPending(pendingRef.current ? "read" : null);
      if (pendingRef.current) void requestStreamSettings(true);
    }
    return () => {
      readControllerRef.current?.abort();
      readControllerRef.current = null;
    };
  }, [enabled, initialSettings, requestStreamSettings, url]);

  const updateStreamSettings = useCallback(
    (patch: Partial<DeviceStreamEncoderSettings>) => {
      const requestPatch = toPatch(patch);
      if (!enabled || !url || !requestPatch || pendingRef.current || writeControllerRef.current)
        return;
      const previous = settingsRef.current ?? DEFAULT_DEVICE_STREAM_SETTINGS;
      const optimistic = parse({ ...previous, ...requestPatch }, previous);
      if (!optimistic) return;
      readControllerRef.current?.abort();
      readControllerRef.current = null;
      const request = ++requestRef.current;
      const controller = new AbortController();
      writeControllerRef.current = controller;
      pendingRef.current = true;
      settingsRef.current = optimistic;
      setStreamSettings(optimistic);
      setPending("write");
      // Let the device client wait for the write before replacing its transport.
      return fetchImpl(url, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestPatch),
        signal: controller.signal,
      })
        .then(async (response) => {
          if (!response.ok) throw new Error(`Stream settings update failed (${response.status})`);
          const next = parse(await response.json(), optimistic);
          if (!next) throw new Error("Stream settings update returned an invalid response");
          if (!controller.signal.aborted && requestRef.current === request) {
            settingsRef.current = next;
            setStreamSettings(next);
            return true;
          }
          return false;
        })
        .catch(() => {
          if (!controller.signal.aborted && requestRef.current === request) {
            settingsRef.current = previous;
            setStreamSettings(previous);
          }
          return false;
        })
        .finally(() => {
          if (writeControllerRef.current === controller) writeControllerRef.current = null;
          if (!controller.signal.aborted && requestRef.current === request) {
            pendingRef.current = false;
            setPending(null);
          }
        });
    },
    [enabled, fetchImpl, parse, toPatch, url],
  );

  const refreshStreamSettings = useCallback(() => {
    if (enabled) void requestStreamSettings(false);
  }, [enabled, requestStreamSettings]);

  return {
    streamSettings: enabled ? streamSettings : null,
    streamSettingsPending: pending !== null,
    streamSettingsWriting: pending === "write",
    updateStreamSettings,
    refreshStreamSettings,
  };
}

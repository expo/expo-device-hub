import { useCallback, useEffect, useRef, useState } from "react";

import { type DeviceGeoFix, type DeviceLocationCapabilities } from "./types";

/** What a backend reports about its simulated-location support and its remembered fix. */
export interface DeviceLocationRead {
  supported: boolean;
  location: DeviceGeoFix | null;
}

export interface DeviceLocationBackend {
  /**
   * Backend memory of the last fix. Absent when the backend keeps none (serve-sim).
   * Resolves null when the read could not be answered, which is retried until it is,
   * because a device the Hub just booted answers only once its backend is up.
   */
  read?: (signal: AbortSignal) => Promise<DeviceLocationRead | null>;
  /** Apply a fix; resolves what was applied. A rejection's message becomes `locationError`. */
  set: (fix: DeviceGeoFix) => Promise<DeviceGeoFix>;
  clear?: () => Promise<void>;
}

interface LocationState extends DeviceLocationRead {
  pending: boolean;
  error: string | null;
}

const READ_RETRY_MS = 3000;
const SET_LOCATION_CAPABILITIES: DeviceLocationCapabilities = {};
const CLEAR_LOCATION_CAPABILITIES: DeviceLocationCapabilities = { clear: true };

const NO_LOCATION: LocationState = {
  supported: false,
  location: null,
  pending: false,
  error: null,
};

function writeFailureMessage(reason: unknown): string {
  const message = reason instanceof Error ? reason.message : "";
  return message || "Location update failed";
}

/** One simulated-location fix per device, held for whichever backend the caller supplies. */
export function useDeviceLocation(backend: DeviceLocationBackend | null, enabled = true) {
  const [state, setState] = useState<LocationState>(NO_LOCATION);
  const generationRef = useRef(0);
  const pendingRef = useRef(false);

  useEffect(() => {
    ++generationRef.current;
    pendingRef.current = false;
    setState(NO_LOCATION);
  }, [backend]);

  useEffect(() => {
    const read = backend?.read;
    if (!enabled || !read) return;

    let cancelled = false;
    let reading = false;
    let controller: AbortController | null = null;

    const attempt = async () => {
      if (cancelled || reading || pendingRef.current) return;
      const generation = generationRef.current;
      reading = true;
      controller = new AbortController();
      try {
        const result = await read(controller.signal);
        if (cancelled || generationRef.current !== generation || !result) return;
        clearInterval(retry);
        setState((current) => ({ ...current, ...result }));
      } catch {
      } finally {
        reading = false;
      }
    };

    void attempt();
    const retry = setInterval(() => void attempt(), READ_RETRY_MS);

    return () => {
      cancelled = true;
      clearInterval(retry);
      controller?.abort();
    };
  }, [backend, enabled]);

  const write = useCallback((run: () => Promise<DeviceGeoFix | null>) => {
    if (pendingRef.current) return;
    // A read started on reopen must not overwrite a newer fix.
    const generation = ++generationRef.current;
    pendingRef.current = true;
    setState((current) => ({ ...current, pending: true, error: null }));
    run().then(
      (location) => {
        if (generationRef.current !== generation) return;
        pendingRef.current = false;
        setState((current) => ({ ...current, location, pending: false }));
      },
      (reason: unknown) => {
        if (generationRef.current !== generation) return;
        pendingRef.current = false;
        setState((current) => ({ ...current, pending: false, error: writeFailureMessage(reason) }));
      },
    );
  }, []);

  const setLocation = useCallback(
    (fix: DeviceGeoFix) => {
      if (!enabled || !backend) return;
      write(() => backend.set(fix));
    },
    [backend, enabled, write],
  );

  const clearLocation = useCallback(() => {
    const clear = backend?.clear;
    if (!enabled || !clear) return;
    write(() => clear().then(() => null));
  }, [backend, enabled, write]);

  const supported = enabled && backend && (!backend.read || state.supported);
  const locationCapabilities: DeviceLocationCapabilities = supported
    ? backend?.clear
      ? CLEAR_LOCATION_CAPABILITIES
      : SET_LOCATION_CAPABILITIES
    : false;

  return {
    location: enabled ? state.location : null,
    locationPending: state.pending,
    locationError: enabled ? state.error : null,
    setLocation,
    clearLocation,
    locationCapabilities,
  };
}

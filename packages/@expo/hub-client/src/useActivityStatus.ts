import { useCallback, useState } from "react";

import { type DeviceActivityStatus } from "./types";

/** Keep stream readiness scoped to the device and credentials that produced it. */
export function useActivityStatus(scope: string | null, enabled = true) {
  // The metrics subscription can pause without changing the shared iOS
  // channel. Keep its event handler stable for logs and device events.
  const subscription = enabled ? scope : null;
  const initialStatus = subscription === null ? "idle" : "loading";
  const [state, setState] = useState<{ scope: string | null; status: DeviceActivityStatus }>({
    scope: subscription,
    status: initialStatus,
  });
  if (state.scope !== subscription) setState({ scope: subscription, status: initialStatus });

  const setActivityStatus = useCallback(
    (status: DeviceActivityStatus) => {
      setState((current) =>
        scope !== null && current.scope === scope && current.status !== status
          ? { scope, status }
          : current,
      );
    },
    [scope],
  );

  return {
    activityStatus: state.scope === subscription ? state.status : initialStatus,
    setActivityStatus,
  };
}

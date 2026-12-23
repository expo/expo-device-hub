export type StreamPhase = "connecting" | "live" | "reconnecting" | "failed";

/**
 * What the viewer is told about the stream. Once a frame has been shown, losing the stream is a
 * reconnect while it recovers by itself. `failed` is any error the caller reports, which asks
 * the viewer to act.
 */
export function streamPhase({
  live,
  hadFrame,
  failed,
}: {
  live: boolean;
  hadFrame: boolean;
  failed: boolean;
}): StreamPhase {
  if (failed) return "failed";
  if (live) return "live";
  return hadFrame ? "reconnecting" : "connecting";
}

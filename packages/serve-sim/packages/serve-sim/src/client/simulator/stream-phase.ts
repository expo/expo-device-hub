export type StreamPhase = "connecting" | "live" | "reconnecting" | "failed";

/// What the viewer is told about the stream. Once a frame has been shown, losing the stream is
/// a reconnect: the last frame stays up and recovery is automatic. Only a failure that will not
/// recover on its own asks the viewer to act.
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

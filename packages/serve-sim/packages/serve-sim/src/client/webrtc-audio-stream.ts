export interface StreamAudioState {
  track: MediaStreamTrack | null;
  statsActive: boolean;
}

interface ManagedAudioEntry {
  track: MediaStreamTrack | null;
  statsActive: boolean;
}

const EMPTY_STATE: StreamAudioState = { track: null, statsActive: false };
const registry = new WeakMap<MediaStream, ManagedAudioEntry>();

function getOrCreateEntry(stream: MediaStream): ManagedAudioEntry {
  let entry = registry.get(stream);
  if (!entry) {
    entry = { track: null, statsActive: false };
    registry.set(stream, entry);
  }
  return entry;
}

/**
 * Stores the gated audio track associated with a video MediaStream without changing
 * the MediaStream object reference passed to `<video>`.
 */
export function setStreamAudioTrack(stream: MediaStream, track: MediaStreamTrack | null): void {
  const entry = getOrCreateEntry(stream);
  if (entry.track === track && (track !== null || !entry.statsActive)) return;
  entry.track = track;
  if (track === null) entry.statsActive = false;
}

export function setStreamAudioStatsActive(stream: MediaStream, active: boolean): void {
  const entry = getOrCreateEntry(stream);
  entry.statsActive = active;
}

export function clearStreamAudioState(stream: MediaStream): void {
  const entry = registry.get(stream);
  if (!entry) return;
  entry.track = null;
  entry.statsActive = false;
}

/** Returns only state explicitly registered by useWebRtcStream after LLP 0032 gating. */
export function getStreamAudioState(stream: MediaStream | null | undefined): StreamAudioState {
  if (!stream || typeof stream !== "object") return EMPTY_STATE;
  const entry = registry.get(stream);
  return entry ? { track: entry.track, statsActive: entry.statsActive } : EMPTY_STATE;
}

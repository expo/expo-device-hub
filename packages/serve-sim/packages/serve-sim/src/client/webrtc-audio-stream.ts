export interface StreamAudioState {
  track: MediaStreamTrack | null;
  statsActive: boolean;
}

type AudioStateListener = (state: StreamAudioState) => void;

interface ManagedAudioEntry {
  track: MediaStreamTrack | null;
  statsActive: boolean;
  listeners: Set<AudioStateListener>;
}

const EMPTY_STATE: StreamAudioState = { track: null, statsActive: false };
const registry = new WeakMap<MediaStream, ManagedAudioEntry>();

function getOrCreateEntry(stream: MediaStream): ManagedAudioEntry {
  let entry = registry.get(stream);
  if (!entry) {
    entry = { track: null, statsActive: false, listeners: new Set() };
    registry.set(stream, entry);
  }
  return entry;
}

function notify(entry: ManagedAudioEntry) {
  const snapshot: StreamAudioState = { track: entry.track, statsActive: entry.statsActive };
  for (const listener of entry.listeners) listener(snapshot);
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
  notify(entry);
}

export function setStreamAudioStatsActive(stream: MediaStream, active: boolean): void {
  const entry = getOrCreateEntry(stream);
  if (entry.statsActive === active) return;
  entry.statsActive = active;
  notify(entry);
}

export function clearStreamAudioState(stream: MediaStream): void {
  const entry = registry.get(stream);
  if (!entry) return;
  if (entry.track === null && !entry.statsActive) return;
  entry.track = null;
  entry.statsActive = false;
  notify(entry);
}

/** Returns only state explicitly registered by useWebRtcStream after LLP 0032 gating. */
export function getStreamAudioState(stream: MediaStream | null | undefined): StreamAudioState {
  if (!stream || typeof stream !== "object") return EMPTY_STATE;
  const entry = registry.get(stream);
  return entry ? { track: entry.track, statsActive: entry.statsActive } : EMPTY_STATE;
}

export function subscribeStreamAudioState(
  stream: MediaStream | null | undefined,
  onChange: AudioStateListener,
): () => void {
  if (!stream || typeof stream !== "object") return () => {};
  const entry = getOrCreateEntry(stream);
  entry.listeners.add(onChange);
  return () => {
    entry.listeners.delete(onChange);
  };
}

export interface StreamAudioState {
  track: MediaStreamTrack | null;
  statsActive: boolean;
}

type AudioStateListener = (state: StreamAudioState) => void;

interface ManagedAudioEntry {
  managed: boolean;
  track: MediaStreamTrack | null;
  statsActive: boolean;
  listeners: Set<AudioStateListener>;
}

const EMPTY_STATE: StreamAudioState = { track: null, statsActive: false };
const registry = new WeakMap<MediaStream, ManagedAudioEntry>();

function getOrCreateEntry(stream: MediaStream): ManagedAudioEntry {
  let entry = registry.get(stream);
  if (!entry) {
    entry = { managed: false, track: null, statsActive: false, listeners: new Set() };
    registry.set(stream, entry);
  }
  return entry;
}

function notify(entry: ManagedAudioEntry) {
  const snapshot: StreamAudioState = { track: entry.track, statsActive: entry.statsActive };
  for (const listener of entry.listeners) listener(snapshot);
}

function readUnmanagedAudioTrack(stream: MediaStream): MediaStreamTrack | null {
  if (typeof stream.getAudioTracks !== "function") return null;
  return (
    stream.getAudioTracks().find((track) => track.readyState !== "ended" && track.muted !== true) ??
    null
  );
}

/**
 * Associates a negotiated, RTP-active audio track with a video MediaStream without
 * changing the MediaStream reference passed to `<video>`.
 * @ref LLP 0032#negotiation — audio availability follows answer + track + first unmute
 */
export function setStreamAudioTrack(stream: MediaStream, track: MediaStreamTrack | null): void {
  const entry = getOrCreateEntry(stream);
  entry.managed = true;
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

export function getStreamAudioState(stream: MediaStream | null | undefined): StreamAudioState {
  if (!stream || typeof stream !== "object") return EMPTY_STATE;
  const entry = registry.get(stream);
  if (entry?.managed) {
    return { track: entry.track, statsActive: entry.statsActive };
  }
  return { track: readUnmanagedAudioTrack(stream), statsActive: entry?.statsActive ?? false };
}

export function subscribeStreamAudioState(
  stream: MediaStream | null | undefined,
  onChange: AudioStateListener,
): () => void {
  if (!stream || typeof stream !== "object") return () => {};
  const entry = getOrCreateEntry(stream);
  entry.listeners.add(onChange);

  // For unmanaged streams (e.g. direct component tests), also observe MediaStream track events.
  let observedTrack: MediaStreamTrack | null = null;
  const onUnmanagedChange = () => {
    if (entry.managed) return;
    const next = readUnmanagedAudioTrack(stream);
    if (observedTrack !== next) {
      observedTrack?.removeEventListener?.("ended", onUnmanagedChange);
      observedTrack = next;
      observedTrack?.addEventListener?.("ended", onUnmanagedChange);
    }
    onChange({ track: next, statsActive: entry.statsActive });
  };

  const canListenStream = typeof stream.addEventListener === "function";
  if (!entry.managed) {
    observedTrack = readUnmanagedAudioTrack(stream);
    observedTrack?.addEventListener?.("ended", onUnmanagedChange);
    if (canListenStream) {
      stream.addEventListener("addtrack", onUnmanagedChange);
      stream.addEventListener("removetrack", onUnmanagedChange);
    }
  }

  return () => {
    entry.listeners.delete(onChange);
    observedTrack?.removeEventListener?.("ended", onUnmanagedChange);
    if (canListenStream) {
      stream.removeEventListener("addtrack", onUnmanagedChange);
      stream.removeEventListener("removetrack", onUnmanagedChange);
    }
  };
}

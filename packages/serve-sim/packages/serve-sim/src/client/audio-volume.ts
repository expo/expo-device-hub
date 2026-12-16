/** Volume and level helpers for the device audio control. */
export const AUDIO_VOLUME_STORAGE_KEY = "serve-sim:audio-volume";
export const DEFAULT_AUDIO_VOLUME = 1;

export function clampAudioVolume(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : DEFAULT_AUDIO_VOLUME;
}

function defaultStorage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

/**
 * Loads the remembered volume per browser. Never reads or stores mute state.
 * @ref LLP 0032#browser-playback — remember volume per browser, never remember unmuted
 */
export function loadSavedAudioVolume(
  storage: Pick<Storage, "getItem"> | null = defaultStorage(),
): number {
  if (!storage) return DEFAULT_AUDIO_VOLUME;
  try {
    const raw = storage.getItem(AUDIO_VOLUME_STORAGE_KEY);
    if (raw === null || raw.trim() === "") return DEFAULT_AUDIO_VOLUME;
    return clampAudioVolume(Number(raw));
  } catch {
    return DEFAULT_AUDIO_VOLUME;
  }
}

/** Persists volume per browser, ignoring storage errors in restricted environments. */
export function saveAudioVolume(
  volume: number,
  storage: Pick<Storage, "setItem"> | null = defaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(AUDIO_VOLUME_STORAGE_KEY, String(clampAudioVolume(volume)));
  } catch {
    /* Viewer storage is optional. */
  }
}

export function measureTimeDomainRms(samples: Float32Array): number {
  let sumSquares = 0;
  for (const s of samples) sumSquares += s * s;
  return samples.length ? Math.sqrt(sumSquares / samples.length) : 0;
}

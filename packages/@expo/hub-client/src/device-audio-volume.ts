/** The device audio volume that a browser remembers. Mute is never remembered. */

export const DEVICE_AUDIO_VOLUME_STORAGE_KEY = "expo-device-hub:audio-volume";
export const DEFAULT_DEVICE_AUDIO_VOLUME = 1;

type VolumeStorage = Pick<Storage, "getItem" | "setItem">;

export function clampAudioVolume(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : DEFAULT_DEVICE_AUDIO_VOLUME;
}

/** `localStorage`, or null where reading it throws (blocked storage, private browsing). */
function defaultStorage(): VolumeStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function readStoredAudioVolume(storage: Pick<Storage, "getItem"> | null = defaultStorage()) {
  try {
    const raw = storage?.getItem(DEVICE_AUDIO_VOLUME_STORAGE_KEY) ?? null;
    if (raw === null || raw.trim() === "") return DEFAULT_DEVICE_AUDIO_VOLUME;
    return clampAudioVolume(Number(raw));
  } catch {
    return DEFAULT_DEVICE_AUDIO_VOLUME;
  }
}

export function writeStoredAudioVolume(
  volume: number,
  storage: Pick<Storage, "setItem"> | null = defaultStorage(),
): void {
  try {
    storage?.setItem(DEVICE_AUDIO_VOLUME_STORAGE_KEY, String(clampAudioVolume(volume)));
  } catch {
    // Blocked storage must not break playback; the volume then lasts for this page only.
  }
}

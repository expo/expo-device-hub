/** WebRTC audio negotiation and browser volume preference helpers. */

export const DEVICE_AUDIO_VOLUME_STORAGE_KEY = "expo-device-hub:audio-volume";
export const DEFAULT_DEVICE_AUDIO_VOLUME = 1;

type MediaDirection = "sendrecv" | "sendonly" | "recvonly" | "inactive";

// @ref LLP 0032#negotiation — require non-zero port, sendonly/sendrecv, and a=ssrc: in m=audio
/**
 * Whether an SDP answer actively sends audio on at least one `m=audio` section.
 * Requires non-zero port, effective direction `sendonly`/`sendrecv`, and `a=ssrc:`,
 * keeping audio hidden against older `serve-emu` builds that emit `sendonly` without SSRC.
 */
export function answerAcceptsAudio(sdp: string | undefined): boolean {
  if (!sdp) return false;
  let sessionDirection: MediaDirection = "sendrecv";
  let sawMediaSection = false;
  let section: { activePort: boolean; direction: MediaDirection; hasSsrc: boolean } | null = null;
  const accepts = () =>
    section !== null &&
    section.activePort &&
    (section.direction === "sendonly" || section.direction === "sendrecv") &&
    section.hasSsrc;

  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith("m=")) {
      if (accepts()) return true;
      sawMediaSection = true;
      const parts = line.slice(2).trim().split(/\s+/);
      const rawPort = parts[1]?.split("/", 1)[0] ?? "";
      const port = /^\d+$/.test(rawPort) ? Number(rawPort) : 0;
      section =
        parts[0] === "audio"
          ? { activePort: port > 0, direction: sessionDirection, hasSsrc: false }
          : null;
      continue;
    }
    const dir = /^a=(sendrecv|sendonly|recvonly|inactive)$/.exec(line);
    if (!sawMediaSection && dir) sessionDirection = dir[1] as MediaDirection;
    if (!section) continue;
    if (dir) section.direction = dir[1] as MediaDirection;
    else if (/^a=ssrc:\d+(?:\s|$)/.test(line)) section.hasSsrc = true;
  }
  return accepts();
}

export function clampAudioVolume(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : DEFAULT_DEVICE_AUDIO_VOLUME;
}

// @ref LLP 0032#browser-playback — remember volume per browser; never remember unmuted
export function readStoredAudioVolume(storage?: Pick<Storage, "getItem"> | null): number {
  try {
    const target =
      storage === undefined ? (typeof localStorage !== "undefined" ? localStorage : null) : storage;
    const raw = target?.getItem(DEVICE_AUDIO_VOLUME_STORAGE_KEY) ?? null;
    if (raw === null) return DEFAULT_DEVICE_AUDIO_VOLUME;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampAudioVolume(parsed) : DEFAULT_DEVICE_AUDIO_VOLUME;
  } catch {
    return DEFAULT_DEVICE_AUDIO_VOLUME;
  }
}

export function writeStoredAudioVolume(
  volume: number,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  const clamped = clampAudioVolume(volume);
  try {
    const target =
      storage === undefined ? (typeof localStorage !== "undefined" ? localStorage : null) : storage;
    target?.setItem(DEVICE_AUDIO_VOLUME_STORAGE_KEY, String(clamped));
  } catch {
    // Private browsing or blocked storage must never break audio playback.
  }
}

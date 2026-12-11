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
  let sessionDir: MediaDirection = "sendrecv";
  let sawMedia = false;
  let sec: { activePort: boolean; dir: MediaDirection; hasSsrc: boolean } | null = null;
  const ok = () =>
    sec !== null &&
    sec.activePort &&
    (sec.dir === "sendonly" || sec.dir === "sendrecv") &&
    sec.hasSsrc;
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith("m=")) {
      if (ok()) return true;
      sawMedia = true;
      const parts = line.slice(2).trim().split(/\s+/);
      const rawPort = parts[1]?.split("/", 1)[0] ?? "";
      sec =
        parts[0] === "audio"
          ? {
              activePort: /^\d+$/.test(rawPort) && Number(rawPort) > 0,
              dir: sessionDir,
              hasSsrc: false,
            }
          : null;
      continue;
    }
    const dir = /^a=(sendrecv|sendonly|recvonly|inactive)$/.exec(line)?.[1] as
      | MediaDirection
      | undefined;
    if (!sawMedia && dir) sessionDir = dir;
    if (!sec) continue;
    if (dir) sec.dir = dir;
    else if (/^a=ssrc:\d+(?:\s|$)/.test(line)) sec.hasSsrc = true;
  }
  return ok();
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
    if (raw === null || raw.trim() === "") return DEFAULT_DEVICE_AUDIO_VOLUME;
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

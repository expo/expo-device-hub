export const AUDIO_VOLUME_STORAGE_KEY = "serve-sim:audio-volume";
export const DEFAULT_AUDIO_VOLUME = 1;
export const AUDIO_ACTIVITY_RMS_THRESHOLD = 0.01;
export const AUDIO_ACTIVITY_HOLD_MS = 600;

type SdpDirection = "sendrecv" | "sendonly" | "recvonly" | "inactive";

function parseSdpDirection(line: string): SdpDirection | null {
  switch (line) {
    case "a=sendrecv":
      return "sendrecv";
    case "a=sendonly":
      return "sendonly";
    case "a=recvonly":
      return "recvonly";
    case "a=inactive":
      return "inactive";
    default:
      return null;
  }
}

/**
 * Returns true when an SDP answer accepts an audio m-line for server->browser
 * playback: non-zero port, effective direction sendonly/sendrecv, and an a=ssrc: line.
 * @ref LLP 0032#negotiation — require non-zero port, sendonly/sendrecv, and a=ssrc:
 */
export function sdpAnswerAcceptsAudio(sdp: string | undefined | null): boolean {
  if (!sdp) return false;
  const lines = sdp.split(/\r?\n/);
  let sessionDirection: SdpDirection | null = null;
  let inMedia = false;
  let inAudio = false;
  let audioPort = 0;
  let audioDirection: SdpDirection | null = null;
  let audioHasSsrc = false;

  const currentSectionAccepted = () => {
    if (!inAudio || audioPort <= 0 || !audioHasSsrc) return false;
    const effective = audioDirection ?? sessionDirection ?? "sendrecv";
    return effective === "sendonly" || effective === "sendrecv";
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("m=")) {
      if (currentSectionAccepted()) return true;
      inMedia = true;
      inAudio = line.startsWith("m=audio ");
      audioPort = 0;
      audioDirection = null;
      audioHasSsrc = false;
      if (inAudio) {
        const portToken = line.split(/\s+/)[1] ?? "";
        if (/^\d+$/.test(portToken)) {
          audioPort = Number.parseInt(portToken, 10);
        }
      }
      continue;
    }
    const direction = parseSdpDirection(line);
    if (!inMedia) {
      if (direction) sessionDirection = direction;
      continue;
    }
    if (!inAudio) continue;
    if (direction) audioDirection = direction;
    else if (/^a=ssrc:\S+/.test(line)) audioHasSsrc = true;
  }

  return currentSectionAccepted();
}

/**
 * Checks the browser-local audio transceiver currentDirection after setRemoteDescription.
 * Undefined passes through for environments/mocks without currentDirection.
 */
export function transceiverAcceptsAudio(
  direction: RTCRtpTransceiverDirection | null | undefined,
): boolean {
  if (direction === undefined) return true;
  return direction === "recvonly" || direction === "sendrecv";
}

export function clampAudioVolume(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_AUDIO_VOLUME;
  return Math.min(1, Math.max(0, value));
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
    if (raw === null) return DEFAULT_AUDIO_VOLUME;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampAudioVolume(parsed) : DEFAULT_AUDIO_VOLUME;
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
  const clamped = clampAudioVolume(volume);
  try {
    storage.setItem(AUDIO_VOLUME_STORAGE_KEY, String(clamped));
  } catch {
    /* Viewer storage is optional. */
  }
}

export function measureTimeDomainRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSquares = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    sumSquares += s * s;
  }
  return Math.sqrt(sumSquares / samples.length);
}

export interface InboundAudioEnergySample {
  energy: number;
  duration: number;
}

/**
 * Extracts whether inbound WebRTC audio stats report audible signal.
 * Serves as a zero-gesture fallback when AudioContext starts suspended.
 */
export function extractInboundAudioActive(
  report: RTCStatsReport,
  previous: InboundAudioEnergySample | null,
): { active: boolean; energy: InboundAudioEnergySample | null } {
  let active = false;
  let nextEnergy = previous;
  for (const entry of report.values()) {
    const stat = entry as {
      type?: string;
      kind?: string;
      mediaType?: string;
      audioLevel?: number;
      totalAudioEnergy?: number;
      totalSamplesDuration?: number;
    };
    if (stat.type !== "inbound-rtp") continue;
    const kind = stat.kind ?? stat.mediaType;
    if (kind !== "audio") continue;
    if (typeof stat.audioLevel === "number" && stat.audioLevel >= AUDIO_ACTIVITY_RMS_THRESHOLD) {
      active = true;
    }
    if (
      typeof stat.totalAudioEnergy === "number" &&
      typeof stat.totalSamplesDuration === "number"
    ) {
      if (previous && stat.totalSamplesDuration > previous.duration) {
        const deltaEnergy = Math.max(0, stat.totalAudioEnergy - previous.energy);
        const deltaDuration = stat.totalSamplesDuration - previous.duration;
        if (Math.sqrt(deltaEnergy / deltaDuration) >= AUDIO_ACTIVITY_RMS_THRESHOLD) {
          active = true;
        }
      }
      nextEnergy = { energy: stat.totalAudioEnergy, duration: stat.totalSamplesDuration };
    }
  }
  return { active, energy: nextEnergy };
}

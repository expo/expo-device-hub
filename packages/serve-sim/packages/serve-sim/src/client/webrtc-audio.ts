export const AUDIO_ACTIVITY_RMS_THRESHOLD = 0.01;
const EPOCH_TIMESTAMP_MIN_MS = 1e12;
const SYNC_SOURCE_STALE_MS = 2_500;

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
export function sdpAnswerAcceptsAudio(sdp: unknown): boolean {
  if (typeof sdp !== "string" || !sdp) return false;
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
 * Undefined (no audio transceiver) fails closed.
 */
export function transceiverAcceptsAudio(
  direction: RTCRtpTransceiverDirection | null | undefined,
): boolean {
  return direction === "recvonly" || direction === "sendrecv";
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

/**
 * Checks RTCRtpReceiver.getSynchronizationSources() for an audible RFC 6464 audio level.
 * Chrome populates this even before a user gesture, when AudioContext is suspended and
 * inbound-rtp audioLevel stays zero on a muted receiver.
 */
export function hasActiveAudioSyncSource(
  peer: Pick<RTCPeerConnection, "getReceivers"> | null | undefined,
  nowMs = Date.now(),
  perfNowMs = typeof performance !== "undefined" ? performance.now() : undefined,
): boolean {
  const receivers = peer?.getReceivers?.();
  if (!receivers) return false;
  for (const receiver of receivers) {
    if (receiver.track?.kind !== "audio") continue;
    for (const source of receiver.getSynchronizationSources?.() ?? []) {
      // Written as !(>=) so NaN never counts as sound.
      if (!((source.audioLevel ?? Number.NaN) >= AUDIO_ACTIVITY_RMS_THRESHOLD)) {
        continue;
      }
      if (typeof source.timestamp === "number") {
        const referenceNow =
          source.timestamp >= EPOCH_TIMESTAMP_MIN_MS ? nowMs : (perfNowMs ?? null);
        if (referenceNow !== null && referenceNow - source.timestamp > SYNC_SOURCE_STALE_MS) {
          continue;
        }
      }
      return true;
    }
  }
  return false;
}

const OPUS_RTPMAP = /^a=rtpmap:(\d+) opus\/48000\/2$/i;
const FMTP = /^a=fmtp:(\d+)(?:\s+(.*))?$/;
const STEREO_PARAM = /^stereo=/i;

/**
 * Asks for stereo Opus: sets `stereo=1` on each Opus `a=fmtp` line of the audio sections,
 * and adds the line after `a=rtpmap` when Opus has none. A line that already asks for stereo,
 * and every other line, stays as it is.
 * @ref LLP 0032#negotiation — stereo from capture to playback; the offer asks for stereo=1
 */
export function requestStereoOpus(sdp: string): string {
  const eol = sdp.includes("\r\n") ? "\r\n" : "\n";
  const sections: string[][] = [[]];
  for (const line of sdp.split(eol)) {
    if (line.startsWith("m=")) sections.push([]);
    sections[sections.length - 1]!.push(line);
  }
  return sections
    .flatMap((section) => {
      if (!section[0]?.startsWith("m=audio ")) return section;
      const opus = new Set(section.flatMap((line) => OPUS_RTPMAP.exec(line)?.[1] ?? []));
      const withFmtp = new Set<string>();
      const rewritten = section.map((line) => {
        const [, pt, params = ""] = FMTP.exec(line) ?? [];
        if (!pt || !opus.has(pt)) return line;
        withFmtp.add(pt);
        const all = params
          .split(";")
          .map((param) => param.trim())
          .filter(Boolean);
        const stereo = all.filter((param) => STEREO_PARAM.test(param));
        if (stereo.length > 0 && stereo.every((param) => param.slice(7).trim() === "1")) {
          return line;
        }
        const kept = all.filter((param) => !STEREO_PARAM.test(param));
        return `a=fmtp:${pt} ${[...kept, "stereo=1"].join(";")}`;
      });
      return rewritten.flatMap((line) => {
        const pt = OPUS_RTPMAP.exec(line)?.[1];
        return pt && !withFmtp.has(pt) ? [line, `a=fmtp:${pt} stereo=1`] : [line];
      });
    })
    .join(eol);
}

/** WebRTC device audio negotiation helpers. */

type MediaDirection = "sendrecv" | "sendonly" | "recvonly" | "inactive";

interface AudioSection {
  activePort: boolean;
  direction: MediaDirection;
  hasSsrc: boolean;
}

const DIRECTION_LINE = /^a=(sendrecv|sendonly|recvonly|inactive)$/;
const SSRC_LINE = /^a=ssrc:\d+(?:\s|$)/;

function sendsAudio(section: AudioSection | null): boolean {
  return (
    section !== null &&
    section.activePort &&
    (section.direction === "sendonly" || section.direction === "sendrecv") &&
    section.hasSsrc
  );
}

// @ref LLP 0032#negotiation — old serve-emu answers sendonly with no a=ssrc: and sends no audio
/**
 * Whether an SDP answer sends audio: an `m=audio` section with a non-zero port, the
 * direction `sendonly` or `sendrecv` (a media-level attribute overrides the session-level
 * one), and an `a=ssrc:` line.
 */
export function answerAcceptsAudio(sdp: string | undefined): boolean {
  if (!sdp) return false;
  let sessionDirection: MediaDirection = "sendrecv";
  let inMedia = false;
  let audio: AudioSection | null = null;
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith("m=")) {
      if (sendsAudio(audio)) return true;
      inMedia = true;
      const [kind, port = ""] = line.slice(2).trim().split(/\s+/);
      const portNumber = port.split("/", 1)[0] ?? "";
      audio =
        kind === "audio"
          ? {
              activePort: /^\d+$/.test(portNumber) && Number(portNumber) > 0,
              direction: sessionDirection,
              hasSsrc: false,
            }
          : null;
      continue;
    }
    const direction = DIRECTION_LINE.exec(line)?.[1] as MediaDirection | undefined;
    if (!inMedia) {
      if (direction) sessionDirection = direction;
      continue;
    }
    if (!audio) continue;
    if (direction) audio.direction = direction;
    else if (SSRC_LINE.test(line)) audio.hasSsrc = true;
  }
  return sendsAudio(audio);
}

/**
 * Reports an audio track once it receives RTP (its first `unmute`), and null when it ends.
 * Returns a function that removes the listeners.
 */
export function watchAudioTrack(
  track: MediaStreamTrack,
  report: (track: MediaStreamTrack | null) => void,
): () => void {
  if (track.readyState === "ended") return () => {};
  let active = true;
  const reveal = () => {
    if (active && track.readyState !== "ended") report(track);
  };
  const stop = () => {
    active = false;
    track.removeEventListener("unmute", reveal);
    track.removeEventListener("ended", onEnded);
  };
  const onEnded = () => {
    if (!active) return;
    stop();
    report(null);
  };
  track.addEventListener("ended", onEnded);
  if (track.muted) track.addEventListener("unmute", reveal, { once: true });
  else reveal();
  return stop;
}

/**
 * The stream for the video element. A server may put its audio track in the same stream as
 * the video (one `a=msid`); the browser adds both tracks before `ontrack` fires. Then a
 * stream with the video track only keeps device audio out of the video element.
 */
export function videoOnlyStream(event: Pick<RTCTrackEvent, "streams" | "track">): MediaStream {
  const stream = event.streams[0];
  if (stream && !stream.getAudioTracks?.().length) return stream;
  return new MediaStream([event.track]);
}

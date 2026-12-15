import { useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";

import { AudioControls } from "../../../@expo/hub-client/src/AudioControls";
import { useDeviceAudio } from "../../../@expo/hub-client/src/useDeviceAudio";
import { useWebRtcStream } from "../../../@expo/hub-client/src/useWebRtcStream";
import { answerAcceptsAudio } from "../../../@expo/hub-client/src/webrtc-audio";

// Runs the real useWebRtcStream against a real serve-sim or serve-emu (through the
// runner's same-origin proxy) and reports what the browser negotiated and received.
const params = new URLSearchParams(location.search);
const devicePath = params.get("device") ?? "";
const android = params.get("platform") === "android";
const peers: RTCPeerConnection[] = [];
const errors: string[] = [];
let audioTrackShown = false;
let controlShown = false;

const NativePeer = window.RTCPeerConnection;
window.RTCPeerConnection = class extends NativePeer {
  constructor(configuration?: RTCConfiguration) {
    super(configuration);
    peers.push(this);
  }
};
window.addEventListener("error", (event) => errors.push(event.message));
window.addEventListener("unhandledrejection", (event) => errors.push(String(event.reason)));

function Harness() {
  const { stream, audioTrack, markFrameDecoded } = useWebRtcStream({
    offerUrl: new URL(`/backend${devicePath}/webrtc/offer`, location.href).href,
    closeUrl: new URL(`/backend${devicePath}/webrtc/close`, location.href).href,
    enabled: true,
    codec: "h264",
    allowCodecFallback: false,
    // The same signaling options as useAndroidDeviceClient and useIosDeviceClient.
    sendIceServersInOffer: !android,
    raiseH264Level: !android,
  });
  if (audioTrack) audioTrackShown = true;
  const audio = useDeviceAudio(audioTrack);
  if (audio.available) controlShown = true;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    const element = videoRef.current;
    if (!element || !stream) return;
    element.srcObject = stream;
    void element.play().catch(() => {});
    const handle = element.requestVideoFrameCallback(() => markFrameDecoded());
    return () => element.cancelVideoFrameCallback(handle);
  }, [stream, markFrameDecoded]);
  return (
    <div style={{ position: "relative" }}>
      <video ref={videoRef} autoPlay muted playsInline />
      <AudioControls audio={audio} />
    </div>
  );
}

async function inboundStats(peer: RTCPeerConnection) {
  const report = await peer.getStats();
  let framesDecoded = 0;
  let audioPackets = 0;
  report.forEach((entry) => {
    if (entry.type !== "inbound-rtp") return;
    if (entry.kind === "video") framesDecoded += entry.framesDecoded ?? 0;
    if (entry.kind === "audio") audioPackets += entry.packetsReceived ?? 0;
  });
  return { framesDecoded, audioPackets };
}

async function measure() {
  const deadline = Date.now() + 30_000;
  let stats = { framesDecoded: 0, audioPackets: 0 };
  while (Date.now() < deadline) {
    const peer = peers.at(-1);
    if (peer) stats = await inboundStats(peer);
    if (stats.framesDecoded > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  // Leave time for a late audio unmute, which must never come without audio RTP.
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  const peer = peers.at(-1);
  if (peer) stats = await inboundStats(peer);
  const video = document.querySelector("video");
  const audioReceiver = peer?.getReceivers().find((receiver) => receiver.track.kind === "audio");
  return {
    peers: peers.length,
    connectionState: peer?.connectionState ?? null,
    offer: peer?.localDescription?.sdp ?? "",
    answer: peer?.remoteDescription?.sdp ?? "",
    answerAcceptsAudio: answerAcceptsAudio(peer?.remoteDescription?.sdp),
    framesDecoded: stats.framesDecoded,
    audioPackets: stats.audioPackets,
    audioReceiverMuted: audioReceiver?.track.muted ?? null,
    audioTrackShown,
    controlShown:
      controlShown || document.querySelector('[data-testid="device-audio-controls"]') !== null,
    videoMuted: video?.muted ?? null,
    videoWidth: video?.videoWidth ?? 0,
    errors,
  };
}

createRoot(document.getElementById("root")!).render(<Harness />);
void measure()
  .catch((error: unknown) => ({ errors: [...errors, String(error)] }))
  .then((result) =>
    fetch("/result", { method: "POST", body: JSON.stringify(result) }).catch(() => {}),
  );

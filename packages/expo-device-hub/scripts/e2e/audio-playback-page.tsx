import { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

import { DeviceScreen } from "../../../@expo/hub-client/src/DeviceScreen";
import { type DeviceScreenClient } from "../../../@expo/hub-client/src/types";
import { NOOP_DEVICE_CLIENT } from "../../../@expo/hub-client/src/useNoopDeviceClient";
import { useWebRtcStream } from "../../../@expo/hub-client/src/useWebRtcStream";

/**
 * The real useWebRtcStream, DeviceScreen, useDeviceAudio and AudioControls in a browser.
 * A sender tab on another origin stands in for a server that sends a tone and canvas video;
 * it captures media, which would let its own origin autoplay, so it must not be the viewer.
 * `?mode=no-rtp` answers audio `sendonly` with an SSRC but sends no audio, as a server that
 * accepted audio but cannot capture.
 */
const mode = new URLSearchParams(location.search).get("mode") ?? "tone";

declare global {
  interface Window {
    __audioE2E: {
      /** Differs on every page load, so the runner knows a navigation finished. */
      loadId: string;
      mode: string;
      framesDecoded: number;
      /** Touches sent to the device: a click on the audio controls must send none. */
      touches: number;
      speakerConnections: number;
      speakerDisconnections: number;
      gains: GainNode[];
      contexts: AudioContext[];
      answer: string;
      errors: string[];
      /** Starts a new peer connection, as an ICE retry does. */
      restart: () => void;
    };
  }
}

const probe: Window["__audioE2E"] = {
  loadId: crypto.randomUUID(),
  mode,
  framesDecoded: 0,
  touches: 0,
  speakerConnections: 0,
  speakerDisconnections: 0,
  gains: [],
  contexts: [],
  answer: "",
  errors: [],
  restart: () => {},
};
window.__audioE2E = probe;
window.addEventListener("error", (event) => probe.errors.push(event.message));
window.addEventListener("unhandledrejection", (event) => probe.errors.push(String(event.reason)));

// Observe, without replacing, what reaches the speakers.
const NativeContext = window.AudioContext;
window.AudioContext = class extends NativeContext {
  constructor(options?: AudioContextOptions) {
    super(options);
    probe.contexts.push(this);
  }
  override createGain() {
    const gain = super.createGain();
    probe.gains.push(gain);
    return gain;
  }
};
const nativeConnect = AudioNode.prototype.connect as (...args: unknown[]) => unknown;
const nativeDisconnect = AudioNode.prototype.disconnect as (...args: unknown[]) => unknown;
AudioNode.prototype.connect = function (this: AudioNode, ...args: unknown[]) {
  if (args[0] instanceof AudioDestinationNode) probe.speakerConnections++;
  return nativeConnect.apply(this, args);
} as AudioNode["connect"];
AudioNode.prototype.disconnect = function (this: AudioNode, ...args: unknown[]) {
  if (args[0] instanceof AudioDestinationNode) probe.speakerDisconnections++;
  return nativeDisconnect.apply(this, args);
} as AudioNode["disconnect"];

/** The tone of each stereo channel: left, then right. audio-playback.ts checks the same values. */
const CHANNEL_TONES_HZ = [440, 1000] as const;

/**
 * The sender's media: a stereo tone, a different one on each channel, and a moving canvas.
 * The sender opens Chrome's fake microphone only because a page that captures media may run
 * audio without a gesture.
 */
async function senderTracks() {
  await navigator.mediaDevices.getUserMedia({ audio: true });
  const context = new NativeContext();
  await context.resume();
  const merger = context.createChannelMerger(2);
  CHANNEL_TONES_HZ.forEach((hz, channel) => {
    const oscillator = context.createOscillator();
    oscillator.frequency.value = hz;
    oscillator.connect(merger, 0, channel);
    oscillator.start();
  });
  const output = context.createMediaStreamDestination();
  merger.connect(output);
  const canvas = document.createElement("canvas");
  canvas.width = 320;
  canvas.height = 640;
  const draw = canvas.getContext("2d")!;
  let frame = 0;
  setInterval(() => {
    draw.fillStyle = `hsl(${frame++ % 360} 60% 50%)`;
    draw.fillRect(0, 0, canvas.width, canvas.height);
  }, 33);
  return {
    audio: output.stream.getAudioTracks()[0]!,
    video: canvas.captureStream(30).getVideoTracks()[0]!,
  };
}

/** The sender tab answers each offer that the runner relays to it. */
async function runSender() {
  for (;;) {
    const next = await fetch("/signal/next");
    if (next.status !== 200) continue;
    const { sdp, mode: offerMode } = (await next.json()) as { sdp: string; mode: string };
    const sender = new RTCPeerConnection();
    await sender.setRemoteDescription({ type: "offer", sdp });
    const tracks = await senderTracks();
    for (const transceiver of sender.getTransceivers()) {
      const kind = transceiver.receiver.track.kind;
      transceiver.direction = "sendonly";
      const track = kind === "video" ? tracks.video : offerMode === "no-rtp" ? null : tracks.audio;
      await transceiver.sender.replaceTrack(track);
    }
    await sender.setLocalDescription(await sender.createAnswer());
    await new Promise<void>((resolve) => {
      if (sender.iceGatheringState === "complete") return resolve();
      sender.addEventListener("icegatheringstatechange", () => {
        if (sender.iceGatheringState === "complete") resolve();
      });
    });
    await fetch("/signal/answer", {
      method: "POST",
      body: JSON.stringify({ type: "answer", sdp: sender.localDescription!.sdp }),
    });
  }
}

/** The viewer's signaling: the runner relays the offer to the sender tab and returns its answer. */
const relayFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.endsWith("/webrtc/offer")) return new Response(null, { status: 204 });
  const offer = JSON.parse(String(init?.body)) as { sdp: string };
  const response = await fetch("/signal/offer", {
    method: "POST",
    body: JSON.stringify({ sdp: offer.sdp, mode }),
    signal: init?.signal,
  });
  const answer = (await response.json()) as { type: string; sdp: string };
  probe.answer = answer.sdp;
  return Response.json(answer);
};

function Harness() {
  const { stream, audioTrack, markFrameDecoded, restart } = useWebRtcStream({
    offerUrl: "https://loopback.test/webrtc/offer",
    closeUrl: "https://loopback.test/webrtc/close",
    enabled: true,
    codec: "h264",
    allowCodecFallback: false,
    sendIceServersInOffer: false,
    fetchImpl: relayFetch,
  });
  probe.restart = restart;
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const attachVideo = useCallback(
    (element: HTMLVideoElement | HTMLCanvasElement | HTMLImageElement | null) =>
      setVideo(element instanceof HTMLVideoElement ? element : null),
    [],
  );
  useEffect(() => {
    if (!video || !stream) return;
    video.srcObject = stream;
    const handle = video.requestVideoFrameCallback(() => {
      probe.framesDecoded++;
      markFrameDecoded();
    });
    return () => video.cancelVideoFrameCallback(handle);
  }, [video, stream, markFrameDecoded]);
  const client: DeviceScreenClient = {
    ...NOOP_DEVICE_CLIENT,
    status: "streaming",
    framePresented: true,
    videoKind: "video",
    attachVideo,
    audioTrack,
    sendTouch: () => void probe.touches++,
  };
  return (
    <div style={{ position: "relative", width: 360, height: 720 }}>
      <DeviceScreen client={client} />
    </div>
  );
}

if (location.pathname === "/sender") void runSender();
else createRoot(document.getElementById("root")!).render(<Harness />);

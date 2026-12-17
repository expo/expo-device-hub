import {
  onExecDisconnect,
  onMicStopped,
  sendMicAudio,
  stopMicAudio,
} from "../../socket/client-control";
import {
  framePolicyBlocks,
  requestFramePermission,
  shouldAskFrameForMicrophone,
} from "./frame-permission";
import { sameSimulator } from "./sim-endpoint";

const MIC_SAMPLE_RATE = 48_000;
// The transport refuses rates outside this range.
const MIN_SAMPLE_RATE = 8_000;
const MAX_SAMPLE_RATE = 96_000;
const CHUNK_SECONDS = 0.02;
const WORKLET_NAME = "serve-sim-mic-capture";

export const BROWSER_MIC_UNSUPPORTED =
  "This browser has no microphone API. Open the preview over HTTPS or localhost, then pick Browser microphone again.";
export const BROWSER_MIC_FRAME_BLOCKED =
  "The page showing this preview blocks the microphone. Allow the microphone when that page asks, then pick Browser microphone again.";
export const BROWSER_MIC_CLAIM_ENDED =
  "This tab no longer sends microphone audio: another session took the source, or the microphone helper restarted. Pick Browser microphone to reconnect this tab.";
export const BROWSER_MIC_REFUSED_IN_FRAME =
  "Microphone access was refused. Allow the microphone when the page showing this preview asks, or in this page's site settings, then pick Browser microphone again.";

/**
 * Why a running capture stopped: the preview connection closed, the server ended this tab's claim
 * on the stream, or the browser ended the microphone track.
 */
export type BrowserMicFailureReason = "disconnected" | "claim-ended" | "track-ended";

export interface BrowserMicSession {
  label: string;
  start(): void;
  stop(): void;
}

export interface HeldBrowserMic {
  udid: string;
  session: BrowserMicSession;
  abort: AbortController;
}

// Closing the tools panel unmounts the tool, so a running feed is held here for the page.
let heldMic: HeldBrowserMic | null = null;
let failedMic: { udid: string; message: string } | null = null;
type FailureListener = (
  udid: string,
  abort: AbortController,
  message: string,
  reason: BrowserMicFailureReason,
) => void;
const failureListeners = new Set<FailureListener>();

function clearHeld(stop: boolean): void {
  if (!heldMic) return;
  const { session } = heldMic;
  heldMic = null;
  window.removeEventListener("pagehide", stopHeldBrowserMic);
  if (stop) session.stop();
}

function stopHeldBrowserMic(): void {
  clearHeld(true);
}

export function takeBrowserMicFailure(udid: string): string | null {
  if (!failedMic || !sameSimulator(failedMic.udid, udid)) return null;
  const { message } = failedMic;
  failedMic = null;
  return message;
}

export function heldBrowserMic(udid: string): HeldBrowserMic | null {
  return heldMic && sameSimulator(heldMic.udid, udid) ? heldMic : null;
}

export function holdBrowserMic(value: HeldBrowserMic): void {
  if (heldMic && heldMic.session !== value.session) clearHeld(true);
  window.addEventListener("pagehide", stopHeldBrowserMic);
  heldMic = value;
}

export function releaseBrowserMic(udid: string): void {
  if (heldMic && sameSimulator(heldMic.udid, udid)) clearHeld(false);
}

export function stopBrowserMicExcept(udid: string | null): void {
  if (heldMic && !sameSimulator(heldMic.udid, udid)) clearHeld(true);
}

// The commands of the Microphone tool for each simulator. Like the capture, the queue belongs to
// the page: the tool starts again each time the viewer opens the Tools panel, and the socket that
// has the commands of the earlier tool stays.
const micCommands = new Map<string, Promise<void>>();

/**
 * Runs `send` after each earlier command of this page for the simulator has its result. So the
 * commands of the Microphone tool, and its stop of the audio after a selection of the stream that
 * it gave up, reach the server in the order of the viewer's actions, also when the Tools panel
 * closed and opened between two of them.
 */
// @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 12: the commands go out in the order of the events (I6)
export function queueMicCommand<T>(udid: string, send: () => T | Promise<T>): Promise<T> {
  const key = udid.toUpperCase();
  const command = (micCommands.get(key) ?? Promise.resolve()).then(send);
  const settled = command.then(
    () => {},
    () => {},
  );
  micCommands.set(key, settled);
  void settled.then(() => {
    if (micCommands.get(key) === settled) micCommands.delete(key);
  });
  return command;
}

// A feed can fail while its tool is unmounted, so failures route through here.
export function reportBrowserMicFailure(
  udid: string,
  abort: AbortController,
  message: string,
  reason: BrowserMicFailureReason,
): void {
  if (heldMic && heldMic.abort === abort) {
    // With no tool mounted to show it, keep the reason for the next one.
    if (failureListeners.size === 0) failedMic = { udid, message };
    clearHeld(false);
  }
  for (const listener of Array.from(failureListeners)) listener(udid, abort, message, reason);
}

export function onBrowserMicFailure(listener: FailureListener): () => void {
  failureListeners.add(listener);
  return () => {
    failureListeners.delete(listener);
  };
}

export function browserMicSupported(): boolean {
  return (
    typeof navigator !== "undefined" &&
    !!navigator.mediaDevices?.getUserMedia &&
    typeof AudioContext !== "undefined"
  );
}

export function browserMicErrorMessage(error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "Microphone access was refused. Allow the microphone in this page's site settings, then pick Browser microphone again.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return "No microphone found on this device. Connect a microphone or choose an audio file.";
  }
  if (name === "NotReadableError") {
    return "The microphone is busy. Close other apps using it, then pick Browser microphone again.";
  }
  return error instanceof Error && error.message
    ? error.message
    : "Could not open the microphone. Pick Browser microphone to retry.";
}

/** Mono Float32 samples to SInt16 little-endian PCM, the format the mic transport carries. */
export function float32ToInt16LE(samples: Float32Array): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i]!;
    const clamped = Number.isNaN(sample) ? 0 : Math.max(-1, Math.min(1, sample));
    view.setInt16(i * 2, Math.round(clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff), true);
  }
  return bytes;
}

// The worklet runs in the audio thread and cannot import this module, so it repeats the
// conversion in float32ToInt16LE. It mixes the input channels to mono and posts one transferred
// buffer per chunk.
const WORKLET_SOURCE = `
class ServeSimMicCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.frames = options.processorOptions.chunkFrames;
    this.view = new DataView(new ArrayBuffer(this.frames * 2));
    this.filled = 0;
  }
  process(inputs) {
    const channels = inputs[0];
    if (!channels || channels.length === 0) return true;
    const length = channels[0].length;
    for (let i = 0; i < length; i++) {
      let sample = 0;
      for (let c = 0; c < channels.length; c++) sample += channels[c][i];
      sample /= channels.length;
      const clamped = sample !== sample ? 0 : Math.max(-1, Math.min(1, sample));
      this.view.setInt16(
        this.filled * 2,
        Math.round(clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff),
        true,
      );
      if (++this.filled === this.frames) {
        const buffer = this.view.buffer;
        this.port.postMessage(buffer, [buffer]);
        this.view = new DataView(new ArrayBuffer(this.frames * 2));
        this.filled = 0;
      }
    }
    return true;
  }
}
registerProcessor("${WORKLET_NAME}", ServeSimMicCapture);
`;

interface Capture {
  node: AudioNode;
  close(): void;
}

async function workletCapture(
  context: AudioContext,
  chunkFrames: number,
  onChunk: (pcm: Uint8Array) => void,
): Promise<Capture | null> {
  if (
    typeof context.audioWorklet?.addModule !== "function" ||
    typeof AudioWorkletNode === "undefined"
  ) {
    return null;
  }
  const url = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: "text/javascript" }));
  try {
    await context.audioWorklet.addModule(url);
  } catch {
    // For example, a content security policy that refuses blob: worklets.
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
  try {
    const node = new AudioWorkletNode(context, WORKLET_NAME, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: { chunkFrames },
    });
    node.port.onmessage = (event: MessageEvent<unknown>) => {
      if (event.data instanceof ArrayBuffer) onChunk(new Uint8Array(event.data));
    };
    return {
      node,
      close() {
        node.port.onmessage = null;
        node.port.close();
        node.disconnect();
      },
    };
  } catch {
    return null;
  }
}

function scriptProcessorCapture(
  context: AudioContext,
  chunkFrames: number,
  onChunk: (pcm: Uint8Array) => void,
): Capture | null {
  if (typeof context.createScriptProcessor !== "function") return null;
  // A script processor takes a power of two only: use the first that holds one chunk.
  let size = 256;
  while (size < chunkFrames && size < 16_384) size *= 2;
  // One input channel makes the browser mix the microphone to mono.
  const node = context.createScriptProcessor(size, 1, 1);
  node.onaudioprocess = (event) => {
    onChunk(float32ToInt16LE(event.inputBuffer.getChannelData(0)));
  };
  return {
    node,
    close() {
      node.onaudioprocess = null;
      node.disconnect();
    },
  };
}

function openAudioContext(): AudioContext {
  try {
    return new AudioContext({ sampleRate: MIC_SAMPLE_RATE });
  } catch {
    return new AudioContext();
  }
}

function closeAudioContext(context: AudioContext): void {
  try {
    void context.close().catch(() => {});
  } catch {}
}

export async function startBrowserMic({
  udid,
  signal,
  onError,
}: {
  udid: string;
  signal: AbortSignal;
  onError: (message: string, reason: BrowserMicFailureReason) => void;
}): Promise<BrowserMicSession> {
  signal.throwIfAborted();
  if (!browserMicSupported()) throw new Error(BROWSER_MIC_UNSUPPORTED);
  // The frame policy rejects getUserMedia at once, and site settings cannot lift it.
  if (framePolicyBlocks("microphone")) {
    requestFramePermission("microphone");
    throw new Error(BROWSER_MIC_FRAME_BLOCKED);
  }
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true },
      video: false,
    });
  } catch (error) {
    // A request that was cancelled while the prompt was open asks the embedding page for nothing.
    signal.throwIfAborted();
    // Without a policy API, a frame policy refusal looks like a site settings refusal.
    const name = error instanceof Error ? error.name : "";
    if ((name === "NotAllowedError" || name === "SecurityError") && shouldAskFrameForMicrophone()) {
      requestFramePermission("microphone");
      throw new Error(BROWSER_MIC_REFUSED_IN_FRAME, { cause: error });
    }
    throw error;
  }
  let stopped = false;
  let started = false;
  let ready = false;
  let context: AudioContext | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let capture: Capture | null = null;
  let silent: GainNode | undefined;
  let unsubscribe: (() => void) | undefined;
  const onStateChange = () => {
    if (!stopped && context && context.state !== "running" && context.state !== "closed") {
      void context.resume().catch(() => {});
    }
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (started) stopMicAudio(udid);
    unsubscribe?.();
    signal.removeEventListener("abort", stop);
    capture?.close();
    source?.disconnect();
    silent?.disconnect();
    if (context) {
      if (typeof context.removeEventListener === "function") {
        context.removeEventListener("statechange", onStateChange);
      }
      closeAudioContext(context);
    }
    for (const track of stream.getTracks()) {
      track.removeEventListener("ended", ended);
      track.stop();
    }
  };
  const fail = (reason: BrowserMicFailureReason, message: string) => {
    if (stopped) return;
    stop();
    if (ready) onError(message, reason);
  };
  const ended = () =>
    fail("track-ended", "The microphone stopped. Pick Browser microphone again to reconnect.");
  const disconnected = () =>
    fail(
      "disconnected",
      "The preview connection closed. Reconnect, then pick Browser microphone again.",
    );
  signal.addEventListener("abort", stop, { once: true });

  try {
    if (signal.aborted) {
      stop();
      signal.throwIfAborted();
    }
    for (const track of stream.getTracks()) track.addEventListener("ended", ended);
    context = openAudioContext();
    try {
      source = context.createMediaStreamSource(stream);
    } catch {
      // A browser can refuse a stream whose rate is not the context's: use the device's rate.
      closeAudioContext(context);
      context = new AudioContext();
      source = context.createMediaStreamSource(stream);
    }
    if (context.state !== "running" && context.state !== "closed") {
      try {
        await context.resume();
      } catch (error) {
        if (!stopped) throw error;
      }
    }
    if (stopped) {
      signal.throwIfAborted();
      throw new Error(
        "The microphone stopped before it could start. Pick Browser microphone to retry.",
      );
    }
    signal.throwIfAborted();
    if (context.state !== "running") {
      throw new Error(
        `Browser audio capture could not start (AudioContext is ${context.state}). Pick Browser microphone to retry.`,
      );
    }
    if (typeof context.addEventListener === "function") {
      context.addEventListener("statechange", onStateChange);
    }
    const sampleRate = Math.round(context.sampleRate);
    if (!(sampleRate >= MIN_SAMPLE_RATE && sampleRate <= MAX_SAMPLE_RATE)) {
      throw new Error(
        `This browser's microphone sample rate (${sampleRate} Hz) is not supported. Try another browser.`,
      );
    }
    const chunkFrames = Math.max(128, Math.round(sampleRate * CHUNK_SECONDS));
    const forward = (pcm: Uint8Array) => {
      if (stopped || !started) return;
      if (sendMicAudio(udid, pcm, sampleRate) === "disconnected") disconnected();
    };
    const worklet = await workletCapture(context, chunkFrames, forward);
    if (stopped) {
      worklet?.close();
      signal.throwIfAborted();
      throw new Error(
        "The microphone stopped before it could start. Pick Browser microphone to retry.",
      );
    }
    const opened = worklet ?? scriptProcessorCapture(context, chunkFrames, forward);
    if (!opened) {
      throw new Error("This browser cannot capture microphone audio. Try another browser.");
    }
    capture = opened;
    // The graph runs only while it reaches the destination. Zero gain keeps the speakers silent.
    silent = context.createGain();
    silent.gain.value = 0;
    source.connect(capture.node);
    capture.node.connect(silent);
    silent.connect(context.destination);

    ready = true;
    return {
      label: stream.getAudioTracks()[0]?.label || "Browser microphone",
      start() {
        if (stopped || started) return;
        started = true;
        const offDisconnect = onExecDisconnect(disconnected);
        // The server ended the claim of this socket: another session took the source, or the
        // helper stopped or was replaced. The stream must be selected again before more audio.
        const offStopped = onMicStopped(udid, () => fail("claim-ended", BROWSER_MIC_CLAIM_ENDED));
        unsubscribe = () => {
          offDisconnect();
          offStopped();
        };
      },
      stop,
    };
  } catch (error) {
    stop();
    throw error;
  }
}

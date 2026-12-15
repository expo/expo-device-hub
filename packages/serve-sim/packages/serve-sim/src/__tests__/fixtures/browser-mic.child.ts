import { beforeEach, expect, mock, test } from "bun:test";

let sendResult = "sent";
let sentChunks: { udid: string; pcm: Uint8Array; sampleRate: number }[] = [];
let audioStops: string[] = [];
let disconnected: (() => void) | undefined;
let micStopped: (() => void) | undefined;
let micStoppedUdid: string | undefined;
mock.module("../../socket/client-control", () => ({
  sendMicAudio(udid: string, pcm: Uint8Array, sampleRate: number) {
    sentChunks.push({ udid, pcm, sampleRate });
    return sendResult;
  },
  stopMicAudio(udid: string) {
    audioStops.push(udid);
  },
  onMicStopped(udid: string, listener: () => void) {
    micStoppedUdid = udid;
    micStopped = listener;
    return () => {
      micStopped = undefined;
    };
  },
  onExecDisconnect(listener: () => void) {
    disconnected = listener;
    return () => {
      disconnected = undefined;
    };
  },
}));
const {
  BROWSER_MIC_CLAIM_ENDED,
  BROWSER_MIC_FRAME_BLOCKED,
  BROWSER_MIC_REFUSED_IN_FRAME,
  BROWSER_MIC_UNSUPPORTED,
  browserMicErrorMessage,
  browserMicSupported,
  float32ToInt16LE,
  heldBrowserMic,
  holdBrowserMic,
  onBrowserMicFailure,
  queueMicCommand,
  releaseBrowserMic,
  reportBrowserMicFailure,
  startBrowserMic,
  stopBrowserMicExcept,
  takeBrowserMicFailure,
} = await import("../../client/utils/browser-mic");

const UDID = "AABBCCDD-2222-3333-4444-555555555555";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

class Track extends EventTarget {
  label = "Test microphone";
  stops = 0;
  stop() {
    this.stops++;
  }
}

class FakeNode {
  outputs: unknown[] = [];
  disconnects = 0;
  connect(target: unknown) {
    this.outputs.push(target);
    return target;
  }
  disconnect() {
    this.disconnects++;
  }
}
class FakeGain extends FakeNode {
  gain = { value: 1 };
}
class FakeScriptProcessor extends FakeNode {
  onaudioprocess: ((event: unknown) => void) | null = null;
  constructor(
    readonly bufferSize: number,
    readonly inputChannels: number,
    readonly outputChannels: number,
  ) {
    super();
  }
}
class FakeWorkletNode extends FakeNode {
  port = {
    onmessage: null as ((event: { data: unknown }) => void) | null,
    closes: 0,
    close() {
      this.closes++;
    },
  };
  constructor(
    readonly context: FakeAudioContext,
    readonly name: string,
    readonly options: {
      numberOfInputs?: number;
      numberOfOutputs?: number;
      processorOptions?: { chunkFrames?: number };
    },
  ) {
    super();
    workletNodes.push(this);
  }
}
class FakeAudioContext extends EventTarget {
  state = contextState;
  sampleRate = contextSampleRate;
  destination = { name: "destination" };
  resumes = 0;
  closes = 0;
  sources: FakeNode[] = [];
  gains: FakeGain[] = [];
  processors: FakeScriptProcessor[] = [];
  audioWorklet: { addModule(url: string): Promise<void> } | undefined;
  createScriptProcessor:
    | ((size: number, inputs: number, outputs: number) => FakeScriptProcessor)
    | undefined;
  constructor(readonly options?: { sampleRate?: number }) {
    super();
    contexts.push(this);
    if (options && rejectContextOptions) throw new Error("sampleRate is not supported");
    if (workletAvailable) {
      this.audioWorklet = {
        addModule: async (url: string) => {
          addedModules.push(url);
          moduleSources.push(await (blobs.get(url)?.text() ?? Promise.resolve("")));
          if (onAddModule) await onAddModule(url);
          if (addModuleFails) throw new Error("blob worklets are blocked");
        },
      };
    }
    if (scriptProcessorAvailable) {
      this.createScriptProcessor = (size, inputs, outputs) => {
        const node = new FakeScriptProcessor(size, inputs, outputs);
        this.processors.push(node);
        return node;
      };
    }
  }
  resume() {
    this.resumes++;
    return resume(this);
  }
  async close() {
    this.closes++;
    this.state = "closed";
  }
  createMediaStreamSource(stream: unknown) {
    if (sourceRejectsContext?.(this)) throw new Error("sample rates differ");
    const node = new FakeNode();
    sourceStreams.push(stream);
    this.sources.push(node);
    return node;
  }
  createGain() {
    const node = new FakeGain();
    this.gains.push(node);
    return node;
  }
}

let track: Track;
let errors: string[];
let reasons: string[];
let media: (constraints?: unknown) => Promise<unknown>;
let controller: AbortController;
let contexts: FakeAudioContext[];
let workletNodes: FakeWorkletNode[];
let contextState: string;
let contextSampleRate: number;
let rejectContextOptions: boolean;
let workletAvailable: boolean;
let scriptProcessorAvailable: boolean;
let addModuleFails: boolean;
let onAddModule: ((url: string) => Promise<void>) | undefined;
let addedModules: string[];
let moduleSources: string[];
let revoked: string[];
let blobs: Map<string, Blob>;
let sourceStreams: unknown[];
let sourceRejectsContext: ((context: FakeAudioContext) => boolean) | undefined;
let resume: (context: FakeAudioContext) => Promise<void>;
const globals = globalThis as Record<string, unknown>;
let pageHideListeners: Set<() => void>;
const stream = () => ({ getTracks: () => [track], getAudioTracks: () => [track] });

beforeEach(() => {
  track = new Track();
  errors = [];
  reasons = [];
  sentChunks = [];
  audioStops = [];
  sendResult = "sent";
  disconnected = undefined;
  micStopped = undefined;
  micStoppedUdid = undefined;
  controller = new AbortController();
  contexts = [];
  workletNodes = [];
  contextState = "running";
  contextSampleRate = 48_000;
  rejectContextOptions = false;
  workletAvailable = true;
  scriptProcessorAvailable = true;
  addModuleFails = false;
  onAddModule = undefined;
  addedModules = [];
  moduleSources = [];
  revoked = [];
  blobs = new Map();
  sourceStreams = [];
  sourceRejectsContext = undefined;
  resume = async (context) => {
    context.state = "running";
  };
  media = async () => stream();
  globals.navigator = {
    mediaDevices: { getUserMedia: (constraints: unknown) => media(constraints) },
  };
  globals.AudioContext = FakeAudioContext;
  globals.AudioWorkletNode = FakeWorkletNode;
  URL.createObjectURL = (blob: Blob) => {
    const url = `blob:test/${blobs.size + 1}`;
    blobs.set(url, blob);
    return url;
  };
  URL.revokeObjectURL = (url: string) => {
    revoked.push(url);
  };
  pageHideListeners = new Set();
  globals.window = {
    addEventListener(name: string, listener: () => void) {
      if (name === "pagehide") pageHideListeners.add(listener);
    },
    removeEventListener(name: string, listener: () => void) {
      if (name === "pagehide") pageHideListeners.delete(listener);
    },
  };
  globals.document = {};
  stopBrowserMicExcept(null);
  takeBrowserMicFailure("DEVICE-A");
  takeBrowserMicFailure("DEVICE-B");
  takeBrowserMicFailure(UDID);
});
const begin = () =>
  startBrowserMic({
    udid: UDID,
    signal: controller.signal,
    onError: (message, reason) => {
      errors.push(message);
      reasons.push(reason);
    },
  });
const flush = () => new Promise((resolve) => setTimeout(resolve, 5));
/** One 20 ms chunk as the worklet posts it: mono SInt16 LE in a transferred buffer. */
function workletChunk(samples: number[]): { data: ArrayBuffer } {
  const buffer = new ArrayBuffer(samples.length * 2);
  const view = new DataView(buffer);
  samples.forEach((sample, index) => view.setInt16(index * 2, sample, true));
  return { data: buffer };
}

test("float32ToInt16LE scales to little-endian SInt16 and clamps out-of-range samples", () => {
  const bytes = float32ToInt16LE(new Float32Array([0, 1, -1, 0.5, -0.5, 2, -2]));
  expect(bytes).toBeInstanceOf(Uint8Array);
  expect(bytes.length).toBe(14);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const samples = Array.from({ length: 7 }, (_, index) => view.getInt16(index * 2, true));
  expect(samples).toEqual([0, 32767, -32768, 16384, -16384, 32767, -32768]);
  // 16384 is 0x4000: the low byte comes first.
  expect([bytes[6], bytes[7]]).toEqual([0x00, 0x40]);
});

test("float32ToInt16LE writes silence for NaN and clamps infinities", () => {
  const bytes = float32ToInt16LE(new Float32Array([Number.NaN, Infinity, -Infinity]));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  expect([view.getInt16(0, true), view.getInt16(2, true), view.getInt16(4, true)]).toEqual([
    0, 32767, -32768,
  ]);
  expect(float32ToInt16LE(new Float32Array(0)).length).toBe(0);
});

test("browserMicSupported needs getUserMedia and AudioContext", () => {
  expect(browserMicSupported()).toBe(true);
  Reflect.deleteProperty(globals, "AudioContext");
  expect(browserMicSupported()).toBe(false);
  globals.AudioContext = FakeAudioContext;
  globals.navigator = {};
  expect(browserMicSupported()).toBe(false);
  globals.navigator = { mediaDevices: {} };
  expect(browserMicSupported()).toBe(false);
});

test("browserMicErrorMessage tells the user what to do for each browser refusal", () => {
  const named = (name: string, message = "browser detail") =>
    Object.assign(new Error(message), { name });
  const refused =
    "Microphone access was refused. Allow the microphone in this page's site settings, then pick Browser microphone again.";
  const notFound =
    "No microphone found on this device. Connect a microphone or choose an audio file.";
  const busy =
    "The microphone is busy. Close other apps using it, then pick Browser microphone again.";
  const retry = "Could not open the microphone. Pick Browser microphone to retry.";
  expect(browserMicErrorMessage(named("NotAllowedError"))).toBe(refused);
  expect(browserMicErrorMessage(named("SecurityError"))).toBe(refused);
  expect(browserMicErrorMessage(named("NotFoundError"))).toBe(notFound);
  expect(browserMicErrorMessage(named("OverconstrainedError"))).toBe(notFound);
  expect(browserMicErrorMessage(named("NotReadableError"))).toBe(busy);
  expect(browserMicErrorMessage(named("AbortError", "The request was aborted."))).toBe(
    "The request was aborted.",
  );
  expect(browserMicErrorMessage(named("AbortError", ""))).toBe(retry);
  expect(browserMicErrorMessage("NotAllowedError")).toBe(retry);
  expect(browserMicErrorMessage(undefined)).toBe(retry);
});

test("a browser with no microphone API is refused before any prompt", async () => {
  let opened = 0;
  media = async () => {
    opened++;
    return stream();
  };
  Reflect.deleteProperty(globals, "AudioContext");
  await expect(begin()).rejects.toThrow(BROWSER_MIC_UNSUPPORTED);
  expect(opened).toBe(0);
});

test("a frame that blocks the microphone asks the embedding page and does not open it", async () => {
  const posted: unknown[] = [];
  let opened = 0;
  media = async () => {
    opened++;
    return stream();
  };
  Object.assign(globals.window as object, {
    parent: { postMessage: (message: unknown) => posted.push(message) },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  });
  Object.assign(globals.document as object, { permissionsPolicy: { allowsFeature: () => false } });
  await expect(begin()).rejects.toThrow(BROWSER_MIC_FRAME_BLOCKED);
  expect(posted).toEqual([{ type: "serve-sim:permission-request", permission: "microphone" }]);
  expect(opened).toBe(0);
});

test("a frame that allows the microphone opens it without asking the embedding page", async () => {
  const posted: unknown[] = [];
  Object.assign(globals.window as object, {
    parent: { postMessage: (message: unknown) => posted.push(message) },
  });
  Object.assign(globals.document as object, {
    permissionsPolicy: { allowsFeature: (feature: string) => feature === "microphone" },
  });
  const session = await begin();
  session.stop();
  expect(posted).toEqual([]);
  expect(sourceStreams.length).toBe(1);
});

test("a framed browser with no policy API asks the embedding page when getUserMedia is refused", async () => {
  const posted: unknown[] = [];
  media = async () => {
    throw Object.assign(new Error("Permission denied"), { name: "NotAllowedError" });
  };
  Object.assign(globals.window as object, {
    parent: { postMessage: (message: unknown) => posted.push(message) },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  });
  await expect(begin()).rejects.toThrow(BROWSER_MIC_REFUSED_IN_FRAME);
  expect(posted).toEqual([{ type: "serve-sim:permission-request", permission: "microphone" }]);
});

test("a framed browser whose policy allows the microphone does not ask the embedding page on refusal", async () => {
  const posted: unknown[] = [];
  media = async () => {
    throw Object.assign(new Error("Permission denied"), { name: "NotAllowedError" });
  };
  Object.assign(globals.window as object, {
    parent: { postMessage: (message: unknown) => posted.push(message) },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  });
  Object.assign(globals.document as object, {
    permissionsPolicy: { allowsFeature: (feature: string) => feature === "microphone" },
  });
  await expect(begin()).rejects.toThrow("Permission denied");
  expect(posted).toEqual([]);
});

test("a request cancelled while the prompt is open does not ask the embedding page when it is refused", async () => {
  const posted: unknown[] = [];
  const stored: string[] = [];
  const pending = deferred<never>();
  let refuse!: (error: unknown) => void;
  media = () =>
    Promise.race([
      pending.promise,
      new Promise<never>((_resolve, reject) => {
        refuse = reject;
      }),
    ]);
  Object.assign(globals.window as object, {
    parent: { postMessage: (message: unknown) => posted.push(message) },
    sessionStorage: {
      getItem: () => null,
      setItem: (key: string) => stored.push(key),
      removeItem() {},
    },
  });
  const opening = begin();
  // Cancel, a closed Tools panel, or a page hide aborts the request. Then the prompt is refused.
  controller.abort();
  refuse(Object.assign(new Error("Permission denied"), { name: "NotAllowedError" }));
  const error = await opening.catch((reason: unknown) => reason);
  expect((error as Error).name).toBe("AbortError");
  expect(posted).toEqual([]);
  expect(stored).toEqual([]);
});

test("asks the browser for echo-cancelled audio only", async () => {
  const asked: unknown[] = [];
  media = async (constraints) => {
    asked.push(constraints);
    return stream();
  };
  const session = await begin();
  expect(asked).toEqual([{ audio: { echoCancellation: true }, video: false }]);
  expect(session.label).toBe("Test microphone");
  session.stop();
});

test("captures through an inline worklet, revokes its URL, and keeps the speakers silent", async () => {
  const session = await begin();
  const context = contexts[0]!;
  expect(contexts.length).toBe(1);
  expect(context.options).toEqual({ sampleRate: 48_000 });
  expect(addedModules.length).toBe(1);
  expect(addedModules[0]).toStartWith("blob:");
  expect(revoked).toEqual(addedModules);
  // Bun rewrites a Blob's JavaScript type, so check the kind and not the exact string.
  expect(blobs.get(addedModules[0]!)?.type).toContain("javascript");

  const node = workletNodes[0]!;
  expect(workletNodes.length).toBe(1);
  expect(node.context).toBe(context);
  // 20 ms at 48 kHz.
  expect(node.options.processorOptions).toEqual({ chunkFrames: 960 });
  expect(node.options.numberOfInputs).toBe(1);

  // source -> capture -> silent gain -> destination: the graph pulls audio with no local echo.
  const gain = context.gains[0]!;
  expect(context.sources[0]!.outputs).toEqual([node]);
  expect(node.outputs).toEqual([gain]);
  expect(gain.gain.value).toBe(0);
  expect(gain.outputs).toEqual([context.destination]);
  expect(context.processors.length).toBe(0);
  session.stop();
});

test("the worklet mixes channels to mono and posts 20 ms SInt16 LE chunks as transfers", async () => {
  const session = await begin();
  session.stop();
  const posted: { data: ArrayBuffer; transfer: unknown[] }[] = [];
  let registered: { name: string; processor: new (options: unknown) => unknown } | undefined;
  class Processor {
    port = {
      postMessage: (data: ArrayBuffer, transfer: unknown[]) => posted.push({ data, transfer }),
    };
  }
  new Function("AudioWorkletProcessor", "registerProcessor", moduleSources[0]!)(
    Processor,
    (name: string, processor: new (options: unknown) => unknown) => {
      registered = { name, processor };
    },
  );
  expect(registered?.name).toBe(workletNodes[0]!.name);
  const processor = new registered!.processor({ processorOptions: { chunkFrames: 4 } }) as {
    process(inputs: Float32Array[][]): boolean;
  };
  // No input connected yet: stay alive, post nothing.
  expect(processor.process([[]])).toBe(true);
  // Three stereo frames, then three more: one chunk of four, two frames carried over.
  const left = new Float32Array([1, -1, 0.5]);
  const right = new Float32Array([1, -1, -0.5]);
  expect(processor.process([[left, right]])).toBe(true);
  expect(posted.length).toBe(0);
  expect(
    processor.process([[new Float32Array([2, Number.NaN, 0]), new Float32Array([2, 0, 0])]]),
  ).toBe(true);
  expect(posted.length).toBe(1);
  expect(posted[0]!.transfer).toEqual([posted[0]!.data]);
  const view = new DataView(posted[0]!.data);
  expect(posted[0]!.data.byteLength).toBe(8);
  expect([0, 1, 2, 3].map((index) => view.getInt16(index * 2, true))).toEqual([
    32767, -32768, 0, 32767,
  ]);
  // A mono input is not halved.
  processor.process([[new Float32Array([0.5, 0.5])]]);
  expect(posted.length).toBe(2);
  const second = new DataView(posted[1]!.data);
  expect([0, 1, 2, 3].map((index) => second.getInt16(index * 2, true))).toEqual([
    0, 0, 16384, 16384,
  ]);
});

test("sends nothing until started, then forwards each chunk with the device and sample rate", async () => {
  const session = await begin();
  const node = workletNodes[0]!;
  node.port.onmessage?.(workletChunk([1, 2]));
  expect(sentChunks.length).toBe(0);
  session.start();
  expect(micStoppedUdid).toBe(UDID);
  node.port.onmessage?.(workletChunk([258, -2]));
  expect(sentChunks.length).toBe(1);
  expect(sentChunks[0]!.udid).toBe(UDID);
  expect(sentChunks[0]!.sampleRate).toBe(48_000);
  expect(Array.from(sentChunks[0]!.pcm)).toEqual([0x02, 0x01, 0xfe, 0xff]);
  session.stop();
});

test("uses the context's own rate, rounded, when the browser does not grant 48 kHz", async () => {
  contextSampleRate = 44_100.4;
  const session = await begin();
  expect(workletNodes[0]!.options.processorOptions).toEqual({ chunkFrames: 882 });
  session.start();
  workletNodes[0]!.port.onmessage?.(workletChunk([1]));
  expect(sentChunks[0]!.sampleRate).toBe(44_100);
  session.stop();
});

test("a context that rejects the sample-rate option falls back to the default context", async () => {
  rejectContextOptions = true;
  const session = await begin();
  expect(contexts.map((context) => context.options)).toEqual([{ sampleRate: 48_000 }, undefined]);
  expect(contexts[1]!.sources.length).toBe(1);
  session.stop();
  expect(contexts[1]!.closes).toBe(1);
});

test("a context that cannot take the stream at 48 kHz is replaced by the default context", async () => {
  sourceRejectsContext = (context) => context.options !== undefined;
  const session = await begin();
  expect(contexts.length).toBe(2);
  expect(contexts[0]!.closes).toBe(1);
  expect(contexts[1]!.options).toBeUndefined();
  expect(contexts[1]!.sources.length).toBe(1);
  session.stop();
  expect(track.stops).toBe(1);
});

test("a sample rate the transport cannot carry is refused and the microphone released", async () => {
  contextSampleRate = 192_000;
  await expect(begin()).rejects.toThrow("sample rate");
  expect(track.stops).toBe(1);
  expect(contexts[0]!.closes).toBe(1);
  expect(sentChunks.length).toBe(0);
});

test("a suspended context is resumed before capture starts", async () => {
  contextState = "suspended";
  const session = await begin();
  expect(contexts[0]!.resumes).toBe(1);
  session.stop();
});

test("a browser with no worklet captures through a script processor", async () => {
  workletAvailable = false;
  const session = await begin();
  const context = contexts[0]!;
  expect(workletNodes.length).toBe(0);
  const processor = context.processors[0]!;
  // The first power of two that holds 20 ms at 48 kHz, one input channel.
  expect(processor.bufferSize).toBe(1024);
  expect(processor.inputChannels).toBe(1);
  const gain = context.gains[0]!;
  expect(context.sources[0]!.outputs).toEqual([processor]);
  expect(processor.outputs).toEqual([gain]);
  expect(gain.gain.value).toBe(0);
  expect(gain.outputs).toEqual([context.destination]);

  session.start();
  processor.onaudioprocess?.({
    inputBuffer: { getChannelData: () => new Float32Array([1, -1, 0]) },
  });
  expect(sentChunks.length).toBe(1);
  expect(Array.from(sentChunks[0]!.pcm)).toEqual([0xff, 0x7f, 0x00, 0x80, 0x00, 0x00]);
  session.stop();
  expect(processor.onaudioprocess).toBeNull();
  expect(processor.disconnects).toBe(1);
});

test("a worklet module the page may not load falls back to a script processor and revokes the URL", async () => {
  addModuleFails = true;
  const session = await begin();
  expect(addedModules.length).toBe(1);
  expect(revoked).toEqual(addedModules);
  expect(workletNodes.length).toBe(0);
  expect(contexts[0]!.processors.length).toBe(1);
  session.stop();
});

test("with neither capture API the microphone is released and the error says so", async () => {
  workletAvailable = false;
  scriptProcessorAvailable = false;
  await expect(begin()).rejects.toThrow("cannot capture microphone audio");
  expect(track.stops).toBe(1);
  expect(contexts[0]!.closes).toBe(1);
});

test("releases tracks when permission resolves after cancellation", async () => {
  const pending = deferred<unknown>();
  media = () => pending.promise;
  const opening = begin();
  controller.abort();
  pending.resolve(stream());
  await expect(opening).rejects.toThrow();
  expect(track.stops).toBe(1);
  expect(contexts.length).toBe(0);
  expect(sentChunks.length).toBe(0);
});

test("abort while the context resumes stops tracks and closes the context immediately", async () => {
  contextState = "suspended";
  const pending = deferred<void>();
  resume = () => pending.promise;
  const opening = begin();
  await flush();
  controller.abort();
  expect(track.stops).toBe(1);
  expect(contexts[0]!.closes).toBe(1);
  pending.resolve();
  await expect(opening).rejects.toThrow();
  expect(track.stops).toBe(1);
  expect(workletNodes.length).toBe(0);
});

test("stop is idempotent: one audio stop, tracks stopped once, context closed once", async () => {
  const session = await begin();
  session.start();
  const node = workletNodes[0]!;
  const context = contexts[0]!;
  session.stop();
  session.stop();
  controller.abort();
  expect(audioStops).toEqual([UDID]);
  expect(track.stops).toBe(1);
  expect(context.closes).toBe(1);
  expect(node.disconnects).toBe(1);
  expect(context.sources[0]!.disconnects).toBe(1);
  expect(context.gains[0]!.disconnects).toBe(1);
  expect(node.port.onmessage).toBeNull();
  expect(node.port.closes).toBe(1);
  expect(disconnected).toBeUndefined();
  expect(micStopped).toBeUndefined();
  // A late chunk and a late track event change nothing.
  track.dispatchEvent(new Event("ended"));
  expect(errors).toEqual([]);
  expect(sentChunks.length).toBe(0);
});

test("stopping a session that never started sends no audio stop", async () => {
  const session = await begin();
  session.stop();
  expect(audioStops).toEqual([]);
  expect(track.stops).toBe(1);
  session.start();
  expect(disconnected).toBeUndefined();
});

test("a started session forwards every chunk until it stops, with no pause", async () => {
  const session = await begin();
  expect(Object.keys(session).sort()).toEqual(["label", "start", "stop"]);
  session.start();
  const node = workletNodes[0]!;
  node.port.onmessage?.(workletChunk([1]));
  node.port.onmessage?.(workletChunk([2]));
  node.port.onmessage?.(workletChunk([3]));
  expect(sentChunks.length).toBe(3);
  expect(audioStops).toEqual([]);
  session.stop();
  node.port.onmessage?.(workletChunk([4]));
  expect(sentChunks.length).toBe(3);
  expect(track.stops).toBe(1);
  expect(audioStops).toEqual([UDID]);
});

test("backpressure drops remain nonfatal", async () => {
  sendResult = "dropped";
  const session = await begin();
  session.start();
  workletNodes[0]!.port.onmessage?.(workletChunk([1]));
  workletNodes[0]!.port.onmessage?.(workletChunk([2]));
  expect(sentChunks.length).toBe(2);
  expect(track.stops).toBe(0);
  expect(errors).toEqual([]);
  session.stop();
});

test("a chunk the preview connection refuses stops the session and says how to recover", async () => {
  sendResult = "disconnected";
  const session = await begin();
  session.start();
  const node = workletNodes[0]!;
  node.port.onmessage?.(workletChunk([1]));
  expect(track.stops).toBe(1);
  expect(contexts[0]!.closes).toBe(1);
  expect(errors).toEqual([
    "The preview connection closed. Reconnect, then pick Browser microphone again.",
  ]);
  expect(reasons).toEqual(["disconnected"]);
  session.stop();
  expect(track.stops).toBe(1);
});

test("transport loss releases the microphone immediately", async () => {
  const session = await begin();
  session.start();
  disconnected?.();
  expect(track.stops).toBe(1);
  expect(errors[0]).toContain("connection closed");
  expect(reasons).toEqual(["disconnected"]);
  session.stop();
  expect(track.stops).toBe(1);
  expect(errors.length).toBe(1);
});

test("ownership loss releases tracks and explains how to reconnect", async () => {
  const session = await begin();
  session.start();
  micStopped?.();
  expect(track.stops).toBe(1);
  // The server ends the claim for more than one cause, so the text names them and the way back.
  expect(errors).toEqual([BROWSER_MIC_CLAIM_ENDED]);
  expect(errors[0]).toContain("another session");
  expect(errors[0]).toContain("helper restarted");
  expect(errors[0]).toContain("Pick Browser microphone");
  expect(reasons).toEqual(["claim-ended"]);
  expect(micStopped).toBeUndefined();
  session.stop();
  expect(track.stops).toBe(1);
});

test("an ended track stops the session and reports a reconnect action", async () => {
  const session = await begin();
  session.start();
  track.dispatchEvent(new Event("ended"));
  expect(track.stops).toBe(1);
  expect(contexts[0]!.closes).toBe(1);
  expect(errors[0]).toContain("reconnect");
  expect(reasons).toEqual(["track-ended"]);
  session.stop();
});

function fakeSession(counter: { stops: number }) {
  return {
    label: "Held microphone",
    start() {},
    stop() {
      counter.stops++;
    },
  };
}
const hold = (udid: string, counter: { stops: number }) => {
  const session = fakeSession(counter);
  holdBrowserMic({ udid, session, abort: new AbortController() });
  return session;
};

test("holding a replacement stops the feed it supersedes", () => {
  const first = { stops: 0 };
  hold("DEVICE-A", first);
  const second = { stops: 0 };
  hold("DEVICE-A", second);
  expect(first.stops).toBe(1);
  expect(second.stops).toBe(0);
  expect(heldBrowserMic("DEVICE-A")?.session.label).toBe("Held microphone");
  expect(heldBrowserMic("DEVICE-B")).toBeNull();
  releaseBrowserMic("DEVICE-A");
  expect(second.stops).toBe(0);
  expect(heldBrowserMic("DEVICE-A")).toBeNull();
});

test("a feed for a device the page left is stopped, the shown one is kept", () => {
  const counter = { stops: 0 };
  hold("DEVICE-A", counter);
  stopBrowserMicExcept("DEVICE-A");
  expect(counter.stops).toBe(0);
  expect(heldBrowserMic("DEVICE-A")).not.toBeNull();
  stopBrowserMicExcept("DEVICE-B");
  expect(counter.stops).toBe(1);
  expect(heldBrowserMic("DEVICE-A")).toBeNull();
});

test("a failure drops the held feed so no later mount adopts a stopped session", () => {
  const counter = { stops: 0 };
  const abort = new AbortController();
  holdBrowserMic({ udid: "DEVICE-A", session: fakeSession(counter), abort });
  const seen: string[] = [];
  const off = onBrowserMicFailure((udid, failed, message, reason) => {
    if (failed === abort) seen.push(`${udid}:${message}:${reason}`);
  });
  reportBrowserMicFailure("DEVICE-A", abort, "The microphone stopped.", "track-ended");
  off();
  expect(seen).toEqual(["DEVICE-A:The microphone stopped.:track-ended"]);
  expect(heldBrowserMic("DEVICE-A")).toBeNull();
  expect(counter.stops).toBe(0);
});

test("a failed held feed keeps its reason for the next panel once", () => {
  const abort = new AbortController();
  holdBrowserMic({ udid: "DEVICE-A", session: fakeSession({ stops: 0 }), abort });
  reportBrowserMicFailure("DEVICE-A", abort, "The microphone stopped.", "track-ended");
  expect(takeBrowserMicFailure("DEVICE-B")).toBeNull();
  expect(takeBrowserMicFailure("DEVICE-A")).toBe("The microphone stopped.");
  expect(takeBrowserMicFailure("DEVICE-A")).toBeNull();
});

test("a failure shown by an open panel is not kept", () => {
  const abort = new AbortController();
  holdBrowserMic({ udid: "DEVICE-A", session: fakeSession({ stops: 0 }), abort });
  const off = onBrowserMicFailure(() => {});
  reportBrowserMicFailure("DEVICE-A", abort, "The microphone stopped.", "track-ended");
  off();
  expect(takeBrowserMicFailure("DEVICE-A")).toBeNull();
});

test("page hide stops a feed that outlived its tool", () => {
  const counter = { stops: 0 };
  hold("DEVICE-A", counter);
  expect(pageHideListeners.size).toBe(1);
  for (const listener of pageHideListeners) listener();
  expect(counter.stops).toBe(1);
  expect(heldBrowserMic("DEVICE-A")).toBeNull();
  expect(pageHideListeners.size).toBe(0);
});

test("aborting during audioWorklet.addModule does not fall back to ScriptProcessor on a closed context", async () => {
  let rejectAdd!: (err: Error) => void;
  onAddModule = () =>
    new Promise<void>((_resolve, reject) => {
      rejectAdd = reject;
    });
  const starting = begin();
  await flush();
  controller.abort(new DOMException("Aborted", "AbortError"));
  rejectAdd(new Error("context closed"));
  await expect(starting).rejects.toThrow("Aborted");
  expect(contexts[0]!.closes).toBe(1);
  expect(contexts[0]!.processors).toHaveLength(0);
  expect(track.stops).toBe(1);
});

test("track ending while AudioContext.resume() is pending stops without loading the worklet", async () => {
  contextState = "suspended";
  let finishResume!: () => void;
  resume = (context) =>
    new Promise<void>((resolve) => {
      finishResume = () => {
        context.state = "running";
        resolve();
      };
    });
  const starting = begin();
  await flush();
  track.dispatchEvent(new Event("ended"));
  finishResume();
  await expect(starting).rejects.toThrow("stopped before it could start");
  expect(errors).toEqual([]);
  expect(addedModules).toHaveLength(0);
  expect(contexts[0]!.closes).toBe(1);
  expect(contexts[0]!.processors).toHaveLength(0);
});

test("track ending while audioWorklet.addModule is pending rejects without calling onError", async () => {
  let finishAdd!: () => void;
  onAddModule = () =>
    new Promise<void>((resolve) => {
      finishAdd = resolve;
    });
  const starting = begin();
  await flush();
  track.dispatchEvent(new Event("ended"));
  finishAdd();
  await expect(starting).rejects.toThrow("stopped before it could start");
  expect(errors).toEqual([]);
  expect(contexts[0]!.closes).toBe(1);
  expect(contexts[0]!.processors).toHaveLength(0);
});

test("startBrowserMic rejects when AudioContext stays suspended after resume()", async () => {
  contextState = "suspended";
  resume = async () => {};
  await expect(begin()).rejects.toThrow("AudioContext is suspended");
  expect(errors).toEqual([]);
  expect(track.stops).toBe(1);
  expect(contexts[0]!.closes).toBe(1);
  expect(addedModules).toHaveLength(0);
});

test("AudioContext statechange resumes a suspended or interrupted context until stopped", async () => {
  const session = await begin();
  const context = contexts[0]!;
  expect(context.resumes).toBe(0);

  context.state = "suspended";
  context.dispatchEvent(new Event("statechange"));
  await flush();
  expect(context.resumes).toBe(1);
  expect(context.state).toBe("running");

  context.state = "interrupted";
  context.dispatchEvent(new Event("statechange"));
  await flush();
  expect(context.resumes).toBe(2);
  expect(context.state).toBe("running");

  session.stop();
  context.state = "suspended";
  context.dispatchEvent(new Event("statechange"));
  await flush();
  expect(context.resumes).toBe(2);
});

test("held session and failure lookups match simulator UDIDs case-insensitively", () => {
  const counter = { stops: 0 };
  hold(UDID.toUpperCase(), counter);
  stopBrowserMicExcept(UDID.toLowerCase());
  expect(counter.stops).toBe(0);
  expect(heldBrowserMic(UDID.toLowerCase())).not.toBeNull();
  releaseBrowserMic(UDID.toLowerCase());
  expect(counter.stops).toBe(0);
  expect(heldBrowserMic(UDID.toUpperCase())).toBeNull();

  const abort = new AbortController();
  holdBrowserMic({ udid: UDID.toUpperCase(), session: fakeSession({ stops: 0 }), abort });
  reportBrowserMicFailure(UDID.toUpperCase(), abort, "The microphone stopped.", "track-ended");
  expect(takeBrowserMicFailure(UDID.toLowerCase())).toBe("The microphone stopped.");
  expect(takeBrowserMicFailure(UDID.toUpperCase())).toBeNull();
});

// @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 12: the commands go out in the order of the events (I6)
test("the commands of the page for one simulator run one at a time, in the order of the calls", async () => {
  const log: string[] = [];
  const first = deferred<string>();
  const one = queueMicCommand(UDID.toUpperCase(), () => {
    log.push("first starts");
    return first.promise;
  });
  // The stop of the audio is not a promise. It waits for its turn too.
  const two = queueMicCommand(UDID.toLowerCase(), () => {
    log.push("stop of the audio");
  });
  const three = queueMicCommand(UDID.toUpperCase(), () => {
    log.push("third starts");
    return "third";
  });
  await flush();
  expect(log).toEqual(["first starts"]);

  first.resolve("first");
  expect(await one).toBe("first");
  expect(await two).toBeUndefined();
  expect(await three).toBe("third");
  expect(log).toEqual(["first starts", "stop of the audio", "third starts"]);
});

test("a command that fails gives its error to its caller, and the next command runs", async () => {
  const log: string[] = [];
  const failed = queueMicCommand(UDID, async () => {
    throw new Error("The microphone operation ended before this command.");
  });
  const thrown = queueMicCommand(UDID, () => {
    throw new Error("control socket not open");
  });
  const next = queueMicCommand(UDID, () => {
    log.push("next starts");
    return "next";
  });
  await expect(failed).rejects.toThrow("The microphone operation ended before this command.");
  await expect(thrown).rejects.toThrow("control socket not open");
  expect(await next).toBe("next");
  expect(log).toEqual(["next starts"]);
});

test("a command for another simulator does not wait", async () => {
  const log: string[] = [];
  const first = deferred<void>();
  const one = queueMicCommand(UDID, () => first.promise);
  await queueMicCommand("11111111-2222-3333-4444-555555555555", () => {
    log.push("other simulator");
  });
  expect(log).toEqual(["other simulator"]);
  first.resolve();
  await one;
});

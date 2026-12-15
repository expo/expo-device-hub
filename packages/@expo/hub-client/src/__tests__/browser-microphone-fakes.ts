import { type BrowserMicrophoneEnvironment } from "../browser-microphone";

/** Fakes of the browser objects that microphone capture uses. They record what the session does. */

type Listener = (event: any) => void;

class Emitter {
  readonly listeners = new Map<string, Set<Listener>>();

  addEventListener(type: string, listener: Listener) {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, (set = new Set()));
    set.add(listener);
  }

  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, event: object = {}) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener({ type, ...event });
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

export class FakeTrack extends Emitter {
  readonly kind = "audio";
  stopped = false;

  stop() {
    this.stopped = true;
  }
}

export class FakeMediaStream {
  readonly tracks: FakeTrack[];

  constructor(tracks: FakeTrack[] = [new FakeTrack()]) {
    this.tracks = tracks;
  }

  getTracks() {
    return this.tracks;
  }
}

export class FakeNode {
  readonly name: string;
  readonly connections: FakeNode[] = [];
  disconnected = false;

  constructor(name: string) {
    this.name = name;
  }

  connect(target: FakeNode) {
    this.connections.push(target);
    return target;
  }

  disconnect() {
    this.disconnected = true;
  }
}

export class FakeGain extends FakeNode {
  readonly gain = { value: 1 };
}

export class FakeScriptProcessor extends FakeNode {
  onaudioprocess: ((event: any) => void) | null = null;
  readonly bufferSize: number;
  readonly inputChannels: number;
  readonly outputChannels: number;

  constructor(bufferSize: number, inputChannels: number, outputChannels: number) {
    super("script-processor");
    this.bufferSize = bufferSize;
    this.inputChannels = inputChannels;
    this.outputChannels = outputChannels;
  }

  /** Delivers one buffer as the browser does. */
  process(channels: Float32Array[]) {
    this.onaudioprocess?.({
      inputBuffer: {
        numberOfChannels: channels.length,
        getChannelData: (channel: number) => channels[channel],
      },
    });
  }
}

type FakeProcessor = { process(inputs: Float32Array[][]): boolean };

/** The port that the next processor takes, as `AudioWorkletProcessor`'s constructor does. */
let pendingPort: { postMessage(data: unknown, transfer?: unknown[]): void } | null = null;

class FakeAudioWorkletProcessor {
  readonly port = pendingPort!;
}

export class FakeWorkletNode extends FakeNode {
  readonly port: { onmessage: ((event: { data: unknown }) => void) | null } = { onmessage: null };
  readonly processor: FakeProcessor;
  readonly options: unknown;
  /** Each transfer list that the processor passed with a message. */
  readonly transfers: unknown[][] = [];

  constructor(context: FakeAudioContext, name: string, options?: unknown) {
    super("worklet");
    this.options = options;
    const Processor = context.processors.get(name);
    if (!Processor) throw new Error(`no registered processor named ${name}`);
    pendingPort = {
      postMessage: (data, transfer = []) => {
        this.transfers.push(transfer);
        this.port.onmessage?.({ data });
      },
    };
    this.processor = new Processor();
    pendingPort = null;
    context.workletNodes.push(this);
  }

  /** Runs the processor on one render quantum. */
  process(channels: Float32Array[]): boolean {
    return this.processor.process([channels]);
  }
}

export class FakeAudioContext {
  sampleRate = 48_000;
  state: "suspended" | "running" | "closed" | "interrupted" = "running";
  readonly destination = new FakeNode("destination");
  readonly processors = new Map<string, new () => FakeProcessor>();
  readonly workletNodes: FakeWorkletNode[] = [];
  readonly sources: FakeNode[] = [];
  readonly gains: FakeGain[] = [];
  readonly scriptProcessors: FakeScriptProcessor[] = [];
  resumeCalls = 0;
  closeCalls = 0;
  audioWorklet: { addModule(url: string): Promise<void> } | undefined;
  resume = async () => {
    this.resumeCalls++;
    this.state = "running";
  };

  async close() {
    this.closeCalls++;
    this.state = "closed";
  }

  createMediaStreamSource(_stream: unknown) {
    const node = new FakeNode("source");
    this.sources.push(node);
    return node;
  }

  createGain() {
    const node = new FakeGain("gain");
    this.gains.push(node);
    return node;
  }

  createScriptProcessor(bufferSize: number, inputChannels: number, outputChannels: number) {
    const node = new FakeScriptProcessor(bufferSize, inputChannels, outputChannels);
    this.scriptProcessors.push(node);
    return node;
  }
}

export class FakeWebSocket extends Emitter {
  readonly url: string;
  readonly protocols: string[] | undefined;
  readyState = 0;
  binaryType = "blob";
  bufferedAmount = 0;
  readonly sent: Array<string | Uint8Array> = [];
  readonly closeCalls: Array<{ code?: number; reason?: string }> = [];

  constructor(url: string, protocols?: string[]) {
    super();
    this.url = url;
    this.protocols = protocols;
  }

  send(data: string | Uint8Array) {
    if (this.readyState !== 1) throw new Error("socket is not open");
    this.sent.push(data);
  }

  close(code?: number, reason?: string) {
    this.closeCalls.push({ code, reason });
    if (this.readyState < 2) this.readyState = 2;
  }

  /** The server accepts the socket. */
  open() {
    this.readyState = 1;
    this.emit("open");
  }

  /** The server sends one JSON text message. */
  message(message: object) {
    this.emit("message", { data: JSON.stringify(message) });
  }

  /** The socket closes without a local `close()`. */
  drop(code = 1006, reason = "") {
    this.readyState = 3;
    this.emit("close", { code, reason });
  }

  get binaryFrames(): Uint8Array[] {
    return this.sent.filter((data): data is Uint8Array => typeof data !== "string");
  }

  get textFrames(): string[] {
    return this.sent.filter((data): data is string => typeof data === "string");
  }
}

export class FakeSessionStorage {
  readonly data = new Map<string, string>();

  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }

  removeItem(key: string): void {
    this.data.delete(key);
  }
}

export class FakeWindow extends Emitter {
  readonly sessionStorage = new FakeSessionStorage();
  readonly parentMessages: Array<{ message: unknown; targetOrigin: string }> = [];
  parent: unknown = this;

  /** Embeds this window inside a fake parent window that records `postMessage` calls. */
  embed() {
    this.parent = {
      postMessage: (message: unknown, targetOrigin: string) => {
        this.parentMessages.push({ message, targetOrigin });
      },
    };
  }
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

export function namedError(name: string, message = name): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

export async function waitFor(condition: () => boolean, label = "the condition") {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** Lets every pending promise callback run. */
export async function settle() {
  for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * A browser with one microphone and worklet support. `addModule` runs the real processor source
 * in a fake worklet scope, so the tests cover the code that the browser would load.
 */
export function createFakeBrowser() {
  const window = new FakeWindow();
  const stream = new FakeMediaStream();
  const contexts: FakeAudioContext[] = [];
  const sockets: FakeWebSocket[] = [];
  const blobs = new Map<string, Blob>();
  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];
  const mediaRequests: unknown[] = [];
  const moduleUrls: string[] = [];

  const browser = {
    window,
    stream,
    contexts,
    sockets,
    createdUrls,
    revokedUrls,
    mediaRequests,
    moduleUrls,
    sampleRate: 48_000,
    contextState: "running" as FakeAudioContext["state"],
    /** False removes `audioWorklet` from each new context. */
    worklet: true,
    /** Replaces the module load, for example with one that fails. */
    addModule: null as ((url: string) => Promise<void>) | null,
    /** Replaces `resume`, for example with one that stays pending. */
    resume: null as (() => Promise<void>) | null,
    getUserMedia: async (_constraints: unknown): Promise<FakeMediaStream> => stream,
    /** True after the browser gave the session the microphone. */
    granted: false,
    document: {} as {
      permissionsPolicy?: { allowsFeature(feature: string): boolean };
      featurePolicy?: { allowsFeature(feature: string): boolean };
    },
    get context(): FakeAudioContext {
      return contexts[contexts.length - 1]!;
    },
    get socket(): FakeWebSocket {
      return sockets[sockets.length - 1]!;
    },
    environment: null as unknown as BrowserMicrophoneEnvironment,
  };

  class Context extends FakeAudioContext {
    constructor() {
      super();
      this.sampleRate = browser.sampleRate;
      this.state = browser.contextState;
      if (browser.resume) this.resume = browser.resume;
      if (browser.worklet) {
        this.audioWorklet = {
          addModule: async (url) => {
            moduleUrls.push(url);
            if (browser.addModule) return browser.addModule(url);
            const blob = blobs.get(url);
            if (!blob || revokedUrls.includes(url)) throw new Error(`cannot load ${url}`);
            const source = await blob.text();
            new Function("registerProcessor", "AudioWorkletProcessor", "sampleRate", source)(
              (name: string, processor: new () => FakeProcessor) =>
                this.processors.set(name, processor),
              FakeAudioWorkletProcessor,
              this.sampleRate,
            );
          },
        };
      }
      contexts.push(this);
    }
  }

  class Socket extends FakeWebSocket {
    constructor(url: string, protocols?: string[]) {
      super(url, protocols);
      sockets.push(this);
    }
  }

  browser.environment = {
    window,
    document: browser.document,
    navigator: {
      mediaDevices: {
        getUserMedia: async (constraints: unknown) => {
          mediaRequests.push(constraints);
          const granted = await browser.getUserMedia(constraints);
          browser.granted = true;
          return granted;
        },
      },
    },
    isSecureContext: true,
    AudioContext: Context,
    AudioWorkletNode: FakeWorkletNode,
    WebSocket: Socket,
    createObjectURL: (blob: Blob) => {
      const url = `blob:fake/${createdUrls.length + 1}`;
      createdUrls.push(url);
      blobs.set(url, blob);
      return url;
    },
    revokeObjectURL: (url: string) => {
      revokedUrls.push(url);
    },
  } as unknown as BrowserMicrophoneEnvironment;

  return browser;
}

export type FakeBrowser = ReturnType<typeof createFakeBrowser>;

/** One render quantum of 128 frames per channel, each channel filled with its value. */
export function quantum(...values: number[]): Float32Array[] {
  return values.map((value) => new Float32Array(128).fill(value));
}

/** The signed 16-bit LE samples of one binary frame, after its 4-byte header. */
export function frameSamples(frame: Uint8Array): number[] {
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const samples: number[] = [];
  for (let offset = 4; offset + 1 < frame.byteLength; offset += 2) {
    samples.push(view.getInt16(offset, true));
  }
  return samples;
}

export function frameSampleRate(frame: Uint8Array): number {
  return new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(0, true);
}

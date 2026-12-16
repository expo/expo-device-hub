import { describe, expect, test } from "bun:test";

import { type AndroidMicrophoneRead } from "../android-microphone";
import {
  browserMayAllowMicrophone,
  browserMicrophoneErrorMessage,
  FRAME_MIC_PERMISSION_REQUESTED_KEY,
  startBrowserMicrophoneSession,
  takeFrameMicrophonePermissionGrant,
  type BrowserMicrophoneEnd,
} from "../browser-microphone";
import { type DeviceMicrophoneSource } from "../types";
import {
  createFakeBrowser,
  deferred,
  type FakeBrowser,
  FakeMediaStream,
  frameSampleRate,
  frameSamples,
  namedError,
  quantum,
  settle,
  waitFor,
} from "./browser-microphone-fakes";

const BASE_URL = "http://localhost:8081/vendor/serve-emu";
const DEVICE = "emulator-5554";

function start(
  browser: FakeBrowser,
  options: { device?: string | null; token?: string; label?: string } = {},
) {
  const events = {
    streaming: 0,
    statuses: [] as AndroidMicrophoneRead[],
    errors: [] as string[],
    ends: [] as BrowserMicrophoneEnd[],
  };
  const session = startBrowserMicrophoneSession({
    baseUrl: BASE_URL,
    device: options.device === undefined ? DEVICE : options.device,
    token: options.token,
    label: options.label,
    environment: browser.environment,
    onStreaming: () => events.streaming++,
    onStatus: (read) => events.statuses.push(read),
    onError: (message) => events.errors.push(message),
    onEnd: (end) => events.ends.push(end),
  });
  return { session, events };
}

/** Emits the server's initial `mic-status` that accepts a live stream socket. */
function acceptSocket(browser: FakeBrowser, label = "browser", serial: string | null = DEVICE) {
  browser.socket.message({
    type: "mic-status",
    microphone: {
      ...(serial === null ? {} : { serial }),
      supported: true,
      stream: "waiting",
      source: {
        kind: "stream",
        label,
        sampleRate: browser.sampleRate,
        bufferedMs: 0,
        droppedMs: 0,
      },
      lastError: null,
    },
  });
}

/** Starts a session and takes it to the point where audio flows. */
async function startStreaming(browser: FakeBrowser, options?: { token?: string; label?: string }) {
  const started = start(browser, options);
  await waitFor(() => browser.sockets.length === 1, "the socket");
  browser.socket.open();
  acceptSocket(browser, options?.label ?? "browser");
  await waitFor(() => started.events.streaming === 1, "the stream");
  return started;
}

/** What a session must leave behind, however it ended. */
function expectReleased(browser: FakeBrowser) {
  for (const track of browser.stream.tracks) {
    expect(track.stopped).toBe(browser.granted);
    expect(track.listenerCount("ended")).toBe(0);
  }
  for (const context of browser.contexts) expect(context.state).toBe("closed");
  expect(browser.window.listenerCount("pagehide")).toBe(0);
}

describe("capture with an AudioWorklet", () => {
  test("asks only for this browser's microphone, with echo cancellation", async () => {
    const browser = createFakeBrowser();
    await startStreaming(browser);
    expect(browser.mediaRequests).toEqual([{ audio: { echoCancellation: true }, video: false }]);
  });

  test("never calls back before it returns", async () => {
    const browser = createFakeBrowser();
    browser.window.parent = {};
    browser.document.permissionsPolicy = { allowsFeature: () => false };
    const { events } = start(browser);
    expect(events.ends).toEqual([]);
    await settle();
    expect(events.ends).toHaveLength(1);
  });

  test("opens the socket with the context's sample rate, the device, and the token", async () => {
    const browser = createFakeBrowser();
    browser.sampleRate = 44_100;
    await startStreaming(browser, { token: "secret", label: "browser" });
    expect(browser.socket.url).toBe(
      "ws://localhost:8081/vendor/serve-emu/ws/microphone?device=emulator-5554&sampleRate=44100&label=browser",
    );
    expect(browser.socket.protocols).toEqual(["serve-emu.token.secret"]);
  });

  test("opens the socket without a subprotocol when there is no token", async () => {
    const browser = createFakeBrowser();
    await startStreaming(browser);
    expect(browser.socket.protocols).toBeUndefined();
  });

  test("loads the processor from a Blob URL and always revokes it", async () => {
    const browser = createFakeBrowser();
    await startStreaming(browser);
    expect(browser.createdUrls).toHaveLength(1);
    expect(browser.moduleUrls).toEqual(browser.createdUrls);
    expect(browser.revokedUrls).toEqual(browser.createdUrls);
  });

  test("routes the capture through a silent gain, so nothing plays on the speakers", async () => {
    const browser = createFakeBrowser();
    await startStreaming(browser);
    const { context } = browser;
    const [source] = context.sources;
    const [worklet] = context.workletNodes;
    const [gain] = context.gains;
    expect(context.scriptProcessors).toHaveLength(0);
    expect(source!.connections).toEqual([worklet!]);
    expect(worklet!.connections).toEqual([gain!]);
    expect(gain!.gain.value).toBe(0);
    expect(gain!.connections).toEqual([context.destination]);
  });

  test("sends 20 ms chunks of mono signed 16-bit LE PCM, clamped", async () => {
    const browser = createFakeBrowser();
    await startStreaming(browser);
    const [worklet] = browser.context.workletNodes;
    const left = new Float32Array(128);
    const right = new Float32Array(128);
    // Louder than full scale on both channels, in both directions.
    left.set([2, -2, 0.5, -0.5]);
    right.set([1, -1, 0, -0.5]);
    expect(worklet!.process([left, right])).toBe(true);
    // 960 samples are 20 ms at 48 kHz. Seven quanta hold 896, so nothing is sent yet.
    for (let index = 0; index < 6; index++) worklet!.process(quantum(0, 0));
    expect(browser.socket.binaryFrames).toHaveLength(0);
    worklet!.process(quantum(0.25, 0.75));
    expect(browser.socket.binaryFrames).toHaveLength(1);

    const frame = browser.socket.binaryFrames[0]!;
    expect(frame.byteLength).toBe(4 + 960 * 2);
    expect(frameSampleRate(frame)).toBe(48_000);
    const samples = frameSamples(frame);
    expect(samples.slice(0, 5)).toEqual([32_767, -32_768, 8_192, -16_384, 0]);
    // The last 64 samples of the chunk are the mean of 0.25 and 0.75.
    expect(samples.slice(896)).toEqual(new Array(64).fill(16_384));
    // The chunk left the worklet thread as a transferred buffer, not a copy.
    expect(worklet!.transfers).toHaveLength(1);
    expect(worklet!.transfers[0]).toHaveLength(1);
  });

  test("keeps the rest of a quantum for the next chunk", async () => {
    const browser = createFakeBrowser();
    await startStreaming(browser);
    const [worklet] = browser.context.workletNodes;
    for (let index = 0; index < 15; index++) worklet!.process(quantum(0.5));
    // 15 quanta are 1,920 samples: exactly 2 chunks.
    expect(browser.socket.binaryFrames).toHaveLength(2);
    expect(frameSamples(browser.socket.binaryFrames[1]!)).toEqual(new Array(960).fill(16_384));
  });

  test("sizes a chunk from the sample rate", async () => {
    const browser = createFakeBrowser();
    browser.sampleRate = 8_000;
    await startStreaming(browser);
    const [worklet] = browser.context.workletNodes;
    worklet!.process(quantum(0));
    expect(browser.socket.binaryFrames).toHaveLength(0);
    worklet!.process(quantum(0));
    expect(browser.socket.binaryFrames).toHaveLength(1);
    expect(browser.socket.binaryFrames[0]!.byteLength).toBe(4 + 160 * 2);
    expect(frameSampleRate(browser.socket.binaryFrames[0]!)).toBe(8_000);
  });

  test("a quantum with no input channel sends nothing", async () => {
    const browser = createFakeBrowser();
    await startStreaming(browser);
    const [worklet] = browser.context.workletNodes;
    for (let index = 0; index < 20; index++) expect(worklet!.process([])).toBe(true);
    expect(browser.socket.binaryFrames).toHaveLength(0);
  });

  test("resumes a suspended context", async () => {
    const browser = createFakeBrowser();
    browser.contextState = "suspended";
    await startStreaming(browser);
    expect(browser.context.resumeCalls).toBe(1);
  });

  test("does not resume a running context", async () => {
    const browser = createFakeBrowser();
    await startStreaming(browser);
    expect(browser.context.resumeCalls).toBe(0);
  });

  test("reports streaming only after the backend accepts the socket with mic-status", async () => {
    const browser = createFakeBrowser();
    const { events } = start(browser);
    await waitFor(() => browser.sockets.length === 1, "the socket");
    await settle();
    expect(events.streaming).toBe(0);
    expect(browser.context.sources).toHaveLength(0);
    // An HTTP 101 open alone must not connect audio or signal streaming before mic-status.
    browser.socket.open();
    await settle();
    expect(events.streaming).toBe(0);
    expect(browser.context.sources).toHaveLength(0);
    acceptSocket(browser);
    await waitFor(() => events.streaming === 1, "the stream");
    expect(browser.socket.binaryType).toBe("arraybuffer");
  });

  test("drops a chunk when the socket is too far behind", async () => {
    const browser = createFakeBrowser();
    await startStreaming(browser);
    const [worklet] = browser.context.workletNodes;
    // More than half a second of 48 kHz mono 16-bit audio waits in the socket.
    browser.socket.bufferedAmount = 48_001;
    for (let index = 0; index < 8; index++) worklet!.process(quantum(0.5));
    expect(browser.socket.binaryFrames).toHaveLength(0);
    browser.socket.bufferedAmount = 0;
    for (let index = 0; index < 8; index++) worklet!.process(quantum(0.5));
    expect(browser.socket.binaryFrames).toHaveLength(1);
  });
});

describe("capture with a ScriptProcessorNode", () => {
  async function expectFallback(browser: FakeBrowser) {
    await startStreaming(browser);
    const { context } = browser;
    expect(context.workletNodes).toHaveLength(0);
    const [source] = context.sources;
    const [processor] = context.scriptProcessors;
    const [gain] = context.gains;
    expect(processor!.outputChannels).toBe(1);
    expect(source!.connections).toEqual([processor!]);
    expect(processor!.connections).toEqual([gain!]);
    expect(gain!.gain.value).toBe(0);
    expect(gain!.connections).toEqual([context.destination]);

    const left = new Float32Array(960);
    const right = new Float32Array(960);
    left.set([2, -2, 0.5, -0.5]);
    right.set([1, -1, 0, -0.5]);
    processor!.process([left, right]);
    expect(browser.socket.binaryFrames).toHaveLength(1);
    const frame = browser.socket.binaryFrames[0]!;
    expect(frameSampleRate(frame)).toBe(48_000);
    expect(frame.byteLength).toBe(4 + 960 * 2);
    expect(frameSamples(frame).slice(0, 5)).toEqual([32_767, -32_768, 8_192, -16_384, 0]);
  }

  test("is used when the browser has no audioWorklet", async () => {
    const browser = createFakeBrowser();
    browser.worklet = false;
    await expectFallback(browser);
    expect(browser.createdUrls).toHaveLength(0);
  });

  test("is used when the browser has no AudioWorkletNode", async () => {
    const browser = createFakeBrowser();
    browser.environment.AudioWorkletNode = null;
    await expectFallback(browser);
  });

  test("is used when the module load fails, and the Blob URL is still revoked", async () => {
    const browser = createFakeBrowser();
    browser.addModule = async () => {
      throw new Error("Refused to load the script because it violates the Content Security Policy");
    };
    await expectFallback(browser);
    expect(browser.createdUrls).toHaveLength(1);
    expect(browser.revokedUrls).toEqual(browser.createdUrls);
  });

  test("is used when the worklet node cannot be made", async () => {
    const browser = createFakeBrowser();
    browser.environment.AudioWorkletNode = class {
      constructor() {
        throw new Error("the processor is not registered");
      }
    } as never;
    await expectFallback(browser);
    expect(browser.revokedUrls).toEqual(browser.createdUrls);
  });

  test("is released on stop", async () => {
    const browser = createFakeBrowser();
    browser.worklet = false;
    const { session } = await startStreaming(browser);
    const [processor] = browser.context.scriptProcessors;
    session.stop();
    expect(processor!.onaudioprocess).toBeNull();
    expect(processor!.disconnected).toBe(true);
    expectReleased(browser);
  });
});

describe("a microphone that cannot start", () => {
  async function expectFailure(browser: FakeBrowser, error: string) {
    const { events } = start(browser);
    await waitFor(() => events.ends.length === 1, "the end");
    expect(events.ends).toEqual([{ reason: "failed", error }]);
    expect(events.streaming).toBe(0);
    expect(browser.sockets).toHaveLength(0);
    expectReleased(browser);
  }

  test("an embedding page's permissions policy blocks the microphone and asks the parent frame", async () => {
    const browser = createFakeBrowser();
    browser.window.embed();
    const asked: string[] = [];
    browser.document.permissionsPolicy = {
      allowsFeature: (feature) => {
        asked.push(feature);
        return false;
      },
    };
    await expectFailure(
      browser,
      "The page showing this preview blocks the microphone. Allow the microphone when that page asks, then try again.",
    );
    expect(asked).toEqual(["microphone"]);
    expect(browser.mediaRequests).toHaveLength(0);
    expect(browser.window.parentMessages).toEqual([
      {
        message: { type: "serve-sim:permission-request", permission: "microphone" },
        targetOrigin: "*",
      },
    ]);
    expect(browser.window.sessionStorage.getItem(FRAME_MIC_PERMISSION_REQUESTED_KEY)).toBe("1");
  });

  test("the older featurePolicy name blocks the microphone and asks the parent frame", async () => {
    const browser = createFakeBrowser();
    browser.window.embed();
    browser.document.featurePolicy = { allowsFeature: () => false };
    await expectFailure(
      browser,
      "The page showing this preview blocks the microphone. Allow the microphone when that page asks, then try again.",
    );
    expect(browser.window.parentMessages).toEqual([
      {
        message: { type: "serve-sim:permission-request", permission: "microphone" },
        targetOrigin: "*",
      },
    ]);
    expect(browser.window.sessionStorage.getItem(FRAME_MIC_PERMISSION_REQUESTED_KEY)).toBe("1");
  });

  for (const name of ["NotAllowedError", "PermissionDeniedError", "SecurityError"]) {
    test(`framed ${name} without a policy API asks the parent frame and names both prompts`, async () => {
      const browser = createFakeBrowser();
      browser.window.embed();
      browser.getUserMedia = async () => {
        throw namedError(name);
      };
      await expectFailure(
        browser,
        "Microphone access was refused. Allow the microphone when the page showing this preview asks, or in your browser settings, then try again.",
      );
      expect(browser.window.parentMessages).toEqual([
        {
          message: { type: "serve-sim:permission-request", permission: "microphone" },
          targetOrigin: "*",
        },
      ]);
      expect(browser.window.sessionStorage.getItem(FRAME_MIC_PERMISSION_REQUESTED_KEY)).toBe("1");
    });
  }

  test("framed NotAllowedError after stop() does not ask the parent frame or write sessionStorage", async () => {
    const browser = createFakeBrowser();
    browser.window.embed();
    const prompt = deferred<never>();
    const opened = deferred<void>();
    browser.getUserMedia = () => {
      opened.resolve();
      return prompt.promise;
    };
    const ends: BrowserMicrophoneEnd[] = [];
    const session = startBrowserMicrophoneSession({
      baseUrl: "http://hub.test/vendor/serve-emu",
      device: DEVICE,
      environment: browser.environment,
      onEnd: (end) => ends.push(end),
    });
    await opened.promise;
    session.stop();
    prompt.reject(namedError("NotAllowedError"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(ends).toEqual([{ reason: "stopped", error: null }]);
    expect(browser.window.parentMessages).toEqual([]);
    expect(browser.window.sessionStorage.getItem(FRAME_MIC_PERMISSION_REQUESTED_KEY)).toBeNull();
  });

  test("framed NotAllowedError when policy already allows microphone does not ask the parent frame", async () => {
    const browser = createFakeBrowser();
    browser.window.embed();
    browser.document.permissionsPolicy = { allowsFeature: () => true };
    browser.getUserMedia = async () => {
      throw namedError("NotAllowedError");
    };
    await expectFailure(
      browser,
      "Microphone permission was denied. Allow microphone access in your browser settings and try again.",
    );
    expect(browser.window.parentMessages).toEqual([]);
    expect(browser.window.sessionStorage.getItem(FRAME_MIC_PERMISSION_REQUESTED_KEY)).toBeNull();
  });

  test("a restricted sessionStorage does not prevent posting the frame permission request", async () => {
    const browser = createFakeBrowser();
    browser.window.embed();
    browser.document.permissionsPolicy = { allowsFeature: () => false };
    browser.environment.sessionStorage = {
      getItem: () => {
        throw new Error("storage blocked");
      },
      setItem: () => {
        throw new Error("storage blocked");
      },
      removeItem: () => {
        throw new Error("storage blocked");
      },
    };
    await expectFailure(
      browser,
      "The page showing this preview blocks the microphone. Allow the microphone when that page asks, then try again.",
    );
    expect(browser.window.parentMessages).toEqual([
      {
        message: { type: "serve-sim:permission-request", permission: "microphone" },
        targetOrigin: "*",
      },
    ]);
  });

  test("a top-level page does not read the policy or post frame permission requests", async () => {
    const browser = createFakeBrowser();
    browser.document.permissionsPolicy = { allowsFeature: () => false };
    const { events } = await startStreaming(browser);
    expect(events.ends).toEqual([]);
    expect(browser.window.parentMessages).toEqual([]);
    expect(browser.window.sessionStorage.getItem(FRAME_MIC_PERMISSION_REQUESTED_KEY)).toBeNull();

    const denied = createFakeBrowser();
    denied.getUserMedia = async () => {
      throw namedError("NotAllowedError");
    };
    await expectFailure(
      denied,
      "Microphone permission was denied. Allow microphone access in your browser settings and try again.",
    );
    expect(denied.window.parentMessages).toEqual([]);
    expect(denied.window.sessionStorage.getItem(FRAME_MIC_PERMISSION_REQUESTED_KEY)).toBeNull();
  });

  test("an embedded page that the policy allows starts", async () => {
    const browser = createFakeBrowser();
    browser.window.embed();
    browser.document.permissionsPolicy = { allowsFeature: () => true };
    const { events } = await startStreaming(browser);
    expect(events.ends).toEqual([]);
    expect(browser.window.parentMessages).toEqual([]);
  });

  for (const name of ["NotAllowedError", "PermissionDeniedError"]) {
    test(`${name} reports a denied permission`, async () => {
      const browser = createFakeBrowser();
      browser.getUserMedia = async () => {
        throw namedError(name);
      };
      await expectFailure(
        browser,
        "Microphone permission was denied. Allow microphone access in your browser settings and try again.",
      );
    });
  }

  for (const name of ["NotFoundError", "DevicesNotFoundError"]) {
    test(`${name} reports that there is no microphone`, async () => {
      const browser = createFakeBrowser();
      browser.getUserMedia = async () => {
        throw namedError(name);
      };
      await expectFailure(browser, "No browser microphone was found.");
    });
  }

  test("NotReadableError reports a microphone that is in use", async () => {
    const browser = createFakeBrowser();
    browser.getUserMedia = async () => {
      throw namedError("NotReadableError");
    };
    await expectFailure(
      browser,
      "Could not read from the browser microphone; another app may be using it.",
    );
  });

  test("another capture error keeps its message", () => {
    expect(browserMicrophoneErrorMessage(namedError("TypeError", "bad constraints"))).toBe(
      "Could not start the browser microphone: bad constraints",
    );
    expect(browserMicrophoneErrorMessage(null)).toBe("Could not start the browser microphone.");
  });
});

describe("takeFrameMicrophonePermissionGrant and browserMayAllowMicrophone", () => {
  test("returns null when no request marker was stored", () => {
    const browser = createFakeBrowser();
    browser.window.embed();
    browser.document.permissionsPolicy = { allowsFeature: () => true };
    expect(takeFrameMicrophonePermissionGrant(browser.environment)).toBeNull();
  });

  test("returns 'allowed' and clears the marker once the frame policy allows microphone", () => {
    const browser = createFakeBrowser();
    browser.window.embed();
    browser.window.sessionStorage.setItem(FRAME_MIC_PERMISSION_REQUESTED_KEY, "1");
    browser.document.permissionsPolicy = { allowsFeature: () => false };
    // Still blocked: keep the marker until the frame actually reloads with allow="microphone".
    expect(takeFrameMicrophonePermissionGrant(browser.environment)).toBeNull();
    expect(browser.window.sessionStorage.getItem(FRAME_MIC_PERMISSION_REQUESTED_KEY)).toBe("1");

    browser.document.permissionsPolicy = { allowsFeature: () => true };
    expect(takeFrameMicrophonePermissionGrant(browser.environment)).toBe("allowed");
    expect(browser.window.sessionStorage.getItem(FRAME_MIC_PERMISSION_REQUESTED_KEY)).toBeNull();
    // Second call returns null because the marker was consumed.
    expect(takeFrameMicrophonePermissionGrant(browser.environment)).toBeNull();
  });

  test("returns 'unknown' and clears the marker when the browser has no policy API", () => {
    const browser = createFakeBrowser();
    browser.window.embed();
    browser.window.sessionStorage.setItem(FRAME_MIC_PERMISSION_REQUESTED_KEY, "1");
    expect(takeFrameMicrophonePermissionGrant(browser.environment)).toBe("unknown");
    expect(browser.window.sessionStorage.getItem(FRAME_MIC_PERMISSION_REQUESTED_KEY)).toBeNull();
    expect(takeFrameMicrophonePermissionGrant(browser.environment)).toBeNull();
  });

  test("returns null and clears a stale marker when top-level", () => {
    const browser = createFakeBrowser();
    browser.window.sessionStorage.setItem(FRAME_MIC_PERMISSION_REQUESTED_KEY, "1");
    expect(takeFrameMicrophonePermissionGrant(browser.environment)).toBeNull();
    expect(browser.window.sessionStorage.getItem(FRAME_MIC_PERMISSION_REQUESTED_KEY)).toBeNull();
  });

  test("returns null safely when sessionStorage throws", () => {
    const browser = createFakeBrowser();
    browser.window.embed();
    browser.environment.sessionStorage = {
      getItem: () => {
        throw new Error("storage blocked");
      },
      setItem: () => {},
      removeItem: () => {},
    };
    expect(takeFrameMicrophonePermissionGrant(browser.environment)).toBeNull();
  });

  test("browserMayAllowMicrophone returns false only when browser permissions report denied", async () => {
    const browser = createFakeBrowser();
    expect(await browserMayAllowMicrophone(browser.environment)).toBe(true);

    browser.environment.navigator = {
      permissions: { query: async () => ({ state: "denied" }) },
    };
    expect(await browserMayAllowMicrophone(browser.environment)).toBe(false);

    browser.environment.navigator = {
      permissions: { query: async () => ({ state: "prompt" }) },
    };
    expect(await browserMayAllowMicrophone(browser.environment)).toBe(true);

    browser.environment.navigator = {
      permissions: {
        query: async () => {
          throw new TypeError("unsupported");
        },
      },
    };
    expect(await browserMayAllowMicrophone(browser.environment)).toBe(true);
  });
});

describe("browser support checks", () => {
  async function expectFailure(browser: FakeBrowser, error: string) {
    const { events } = start(browser);
    await waitFor(() => events.ends.length === 1, "the end");
    expect(events.ends).toEqual([{ reason: "failed", error }]);
    expect(events.streaming).toBe(0);
    expect(browser.sockets).toHaveLength(0);
    expectReleased(browser);
  }

  test("a browser without mediaDevices reports no capture support", async () => {
    const browser = createFakeBrowser();
    browser.environment.navigator = {};
    await expectFailure(browser, "This browser does not support microphone capture.");
  });

  test("an insecure page reports that capture needs HTTPS or localhost", async () => {
    const browser = createFakeBrowser();
    browser.environment.navigator = {};
    browser.environment.isSecureContext = false;
    await expectFailure(
      browser,
      "Microphone capture needs a secure page. Open this page over HTTPS or on localhost.",
    );
  });

  test("a browser without AudioContext releases the microphone", async () => {
    const browser = createFakeBrowser();
    browser.environment.AudioContext = null;
    await expectFailure(browser, "This browser does not support audio capture.");
  });

  test("a browser with no way to capture releases the microphone", async () => {
    const browser = createFakeBrowser();
    browser.worklet = false;
    browser.environment.AudioContext = class extends (browser.environment.AudioContext!) {
      createScriptProcessor = undefined;
    } as never;
    await expectFailure(browser, "This browser does not support audio capture.");
  });

  test("a sample rate that the backend refuses releases the microphone", async () => {
    const browser = createFakeBrowser();
    browser.sampleRate = 4_000;
    await expectFailure(
      browser,
      "The browser microphone uses a sample rate of 4000 Hz, which is not supported.",
    );
  });

  test("a socket that cannot connect reports it", async () => {
    const browser = createFakeBrowser();
    const { events } = start(browser);
    await waitFor(() => browser.sockets.length === 1, "the socket");
    browser.socket.emit("error");
    browser.socket.drop(1006);
    expect(events.ends).toEqual([
      { reason: "failed", error: "Could not connect the browser microphone to the device." },
    ]);
    expectReleased(browser);
  });

  test("a socket that the backend refuses reports the backend's reason", async () => {
    const browser = createFakeBrowser();
    const { events } = start(browser);
    await waitFor(() => browser.sockets.length === 1, "the socket");
    browser.socket.open();
    const refusal = "microphone injection needs an Android emulator; R5CT000 is not one";
    browser.socket.message({ type: "error", error: refusal });
    browser.socket.drop(1008, "microphone needs an Android emulator");
    expect(events.streaming).toBe(0);
    expect(events.errors).toEqual([refusal]);
    expect(events.ends).toEqual([{ reason: "failed", error: refusal }]);
    expectReleased(browser);
  });

  test("a WebSocket constructor that throws reports it", async () => {
    const browser = createFakeBrowser();
    browser.environment.WebSocket = class {
      constructor() {
        throw new Error("insecure connection");
      }
    } as never;
    const { events } = start(browser);
    await waitFor(() => events.ends.length === 1, "the end");
    expect(events.ends).toEqual([
      { reason: "failed", error: "Could not connect the browser microphone to the device." },
    ]);
    expectReleased(browser);
  });
});

describe("stopping", () => {
  test("a stop while streaming sends the stop message and releases everything", async () => {
    const browser = createFakeBrowser();
    const { session, events } = await startStreaming(browser);
    const { context, socket } = browser;
    const [worklet] = context.workletNodes;
    session.stop();

    expect(socket.textFrames).toEqual(['{"type":"stop"}']);
    expect(socket.closeCalls).toEqual([{ code: 1000, reason: "stopped" }]);
    expect(context.sources[0]!.disconnected).toBe(true);
    expect(worklet!.disconnected).toBe(true);
    expect(worklet!.port.onmessage).toBeNull();
    expect(context.gains[0]!.disconnected).toBe(true);
    expect(context.closeCalls).toBe(1);
    expectReleased(browser);
    expect(events.ends).toEqual([{ reason: "stopped", error: null }]);
  });

  test("a stop is idempotent", async () => {
    const browser = createFakeBrowser();
    const { session, events } = await startStreaming(browser);
    session.stop();
    session.stop();
    // The close that follows a local stop is not a failure.
    browser.socket.drop(1000, "stopped");
    session.stop();
    await settle();
    expect(browser.socket.textFrames).toEqual(['{"type":"stop"}']);
    expect(browser.socket.closeCalls).toHaveLength(1);
    expect(browser.context.closeCalls).toBe(1);
    expect(events.ends).toEqual([{ reason: "stopped", error: null }]);
  });

  test("audio that arrives after a stop is not sent", async () => {
    const browser = createFakeBrowser();
    const { session } = await startStreaming(browser);
    const [worklet] = browser.context.workletNodes;
    session.stop();
    for (let index = 0; index < 8; index++) worklet!.process(quantum(0.5));
    expect(browser.socket.binaryFrames).toHaveLength(0);
  });

  test("messages that arrive after a stop are ignored", async () => {
    const browser = createFakeBrowser();
    const { session, events } = await startStreaming(browser);
    session.stop();
    browser.socket.message({ type: "error", error: "late" });
    browser.socket.message({ type: "mic-stopped", reason: "replaced" });
    expect(events.errors).toEqual([]);
    expect(events.ends).toEqual([{ reason: "stopped", error: null }]);
  });

  test("a stop while the permission prompt is open releases the microphone it gets", async () => {
    const browser = createFakeBrowser();
    const prompt = deferred<FakeMediaStream>();
    browser.getUserMedia = () => prompt.promise;
    const { session, events } = start(browser);
    await waitFor(() => browser.mediaRequests.length === 1, "the prompt");
    session.stop();
    expect(events.ends).toEqual([{ reason: "stopped", error: null }]);
    expect(browser.stream.tracks[0]!.stopped).toBe(false);

    prompt.resolve(browser.stream);
    await settle();
    expect(browser.stream.tracks[0]!.stopped).toBe(true);
    expect(browser.contexts).toHaveLength(0);
    expect(browser.sockets).toHaveLength(0);
    expect(events.ends).toHaveLength(1);
    expectReleased(browser);
  });

  test("a stop while the prompt is open ignores a later denial", async () => {
    const browser = createFakeBrowser();
    const prompt = deferred<FakeMediaStream>();
    browser.getUserMedia = () => prompt.promise;
    const { session, events } = start(browser);
    await waitFor(() => browser.mediaRequests.length === 1, "the prompt");
    session.stop();
    prompt.reject(namedError("NotAllowedError"));
    await settle();
    expect(events.ends).toEqual([{ reason: "stopped", error: null }]);
  });

  test("a stop while the context resumes closes the context", async () => {
    const browser = createFakeBrowser();
    browser.contextState = "suspended";
    const resume = deferred<void>();
    browser.resume = () => resume.promise;
    const { session, events } = start(browser);
    await waitFor(() => browser.contexts.length === 1, "the context");
    session.stop();
    expectReleased(browser);
    resume.resolve();
    await settle();
    expect(browser.moduleUrls).toHaveLength(0);
    expect(browser.sockets).toHaveLength(0);
    expect(events.ends).toEqual([{ reason: "stopped", error: null }]);
  });

  test("a stop while the processor loads opens no socket and revokes the Blob URL", async () => {
    const browser = createFakeBrowser();
    const load = deferred<void>();
    browser.addModule = () => load.promise;
    const { session, events } = start(browser);
    await waitFor(() => browser.moduleUrls.length === 1, "the module load");
    session.stop();
    expectReleased(browser);
    load.resolve();
    await settle();
    expect(browser.revokedUrls).toEqual(browser.createdUrls);
    expect(browser.context.workletNodes).toHaveLength(0);
    expect(browser.context.sources).toHaveLength(0);
    expect(browser.sockets).toHaveLength(0);
    expect(events.ends).toEqual([{ reason: "stopped", error: null }]);
  });

  test("a stop while the socket connects closes it without a stop message", async () => {
    const browser = createFakeBrowser();
    const { session, events } = start(browser);
    await waitFor(() => browser.sockets.length === 1, "the socket");
    session.stop();
    expect(browser.socket.sent).toEqual([]);
    expect(browser.socket.closeCalls).toEqual([{ code: 1000, reason: "stopped" }]);
    expectReleased(browser);
    // The socket opens after the stop: nothing starts.
    browser.socket.open();
    await settle();
    expect(events.streaming).toBe(0);
    expect(browser.context.sources).toHaveLength(0);
    expect(browser.socket.sent).toEqual([]);
    expect(events.ends).toEqual([{ reason: "stopped", error: null }]);
  });
});

describe("a stream that ends on its own", () => {
  test("a microphone that goes away ends the stream", async () => {
    const browser = createFakeBrowser();
    const { events } = await startStreaming(browser);
    browser.stream.tracks[0]!.emit("ended");
    expect(events.ends).toEqual([
      { reason: "failed", error: "The browser microphone was disconnected." },
    ]);
    expect(browser.socket.textFrames).toEqual(['{"type":"stop"}']);
    expect(browser.socket.closeCalls).toEqual([{ code: 1000, reason: "stopped" }]);
    expectReleased(browser);
  });

  test("a page that goes away stops the stream", async () => {
    const browser = createFakeBrowser();
    const { events } = await startStreaming(browser);
    browser.window.emit("pagehide");
    expect(events.ends).toEqual([{ reason: "stopped", error: null }]);
    expect(browser.socket.textFrames).toEqual(['{"type":"stop"}']);
    expect(browser.socket.closeCalls).toEqual([{ code: 1000, reason: "stopped" }]);
    expectReleased(browser);
  });

  test("a page that goes away during the permission prompt releases the microphone", async () => {
    const browser = createFakeBrowser();
    const prompt = deferred<FakeMediaStream>();
    browser.getUserMedia = () => prompt.promise;
    const { events } = start(browser);
    await waitFor(() => browser.mediaRequests.length === 1, "the prompt");
    browser.window.emit("pagehide");
    prompt.resolve(browser.stream);
    await settle();
    expect(events.ends).toEqual([{ reason: "stopped", error: null }]);
    expectReleased(browser);
  });

  test("another source that takes the microphone ends the stream", async () => {
    const browser = createFakeBrowser();
    const { events } = await startStreaming(browser);
    browser.socket.message({ type: "mic-stopped", reason: "replaced" });
    expect(events.ends).toEqual([
      {
        reason: "replaced",
        error: "Browser microphone stopped because another source took over.",
      },
    ]);
    // The backend already ended the stream, so it needs no stop message.
    expect(browser.socket.textFrames).toEqual([]);
    expectReleased(browser);
  });

  test("a device session that ends stops the stream", async () => {
    const browser = createFakeBrowser();
    const { events } = await startStreaming(browser);
    browser.socket.message({ type: "mic-stopped", reason: "shutdown" });
    expect(events.ends).toEqual([
      {
        reason: "shutdown",
        error: "Browser microphone stopped because the device session ended.",
      },
    ]);
    expectReleased(browser);
  });

  test("a stop from the backend is a clean stop", async () => {
    const browser = createFakeBrowser();
    const { events } = await startStreaming(browser);
    browser.socket.message({ type: "mic-stopped", reason: "stopped" });
    browser.socket.drop(1000, "stopped");
    expect(events.ends).toEqual([{ reason: "stopped", error: null }]);
    expect(events.errors).toEqual([]);
    expectReleased(browser);
  });

  test("a socket that drops ends the stream", async () => {
    const browser = createFakeBrowser();
    const { events } = await startStreaming(browser);
    browser.socket.drop(1006);
    expect(events.ends).toEqual([
      { reason: "failed", error: "The browser microphone lost its connection to the device." },
    ]);
    expectReleased(browser);
  });

  test("a socket error ends the stream once", async () => {
    const browser = createFakeBrowser();
    const { events } = await startStreaming(browser);
    browser.socket.emit("error");
    browser.socket.drop(1006);
    expect(events.ends).toEqual([
      { reason: "failed", error: "The browser microphone lost its connection to the device." },
    ]);
    expectReleased(browser);
  });
});

describe("messages from the backend", () => {
  test("a status reaches onStatus", async () => {
    const browser = createFakeBrowser();
    const { events } = await startStreaming(browser);
    const source: DeviceMicrophoneSource = {
      kind: "stream",
      label: "browser",
      sampleRate: 48_000,
      bufferedMs: 0,
      droppedMs: 0,
    };
    browser.socket.message({
      type: "mic-status",
      microphone: {
        serial: DEVICE,
        supported: true,
        stream: "waiting",
        source,
        lastError: null,
      },
    });
    expect(events.statuses.at(-1)).toEqual({
      supported: true,
      status: { supported: true, stream: "waiting", source, lastError: null },
    });
  });

  test("an error for a bad frame reaches onError, keeps the stream, and does not mask a later drop", async () => {
    const browser = createFakeBrowser();
    const { events } = await startStreaming(browser);
    browser.socket.message({
      type: "mic-status",
      microphone: {
        serial: DEVICE,
        supported: true,
        stream: "streaming",
        source: {
          kind: "stream",
          label: "browser",
          sampleRate: 48_000,
          bufferedMs: 0,
          droppedMs: 0,
        },
        lastError: null,
      },
    });
    browser.socket.message({ type: "error", error: "bad frame" });
    expect(events.errors).toEqual(["bad frame"]);
    expect(events.ends).toEqual([]);
    expect(browser.stream.tracks[0]!.stopped).toBe(false);
    // A later network drop must report connection loss, not the stale frame error.
    browser.socket.drop(1006);
    expect(events.ends).toEqual([
      { reason: "failed", error: "The browser microphone lost its connection to the device." },
    ]);
  });

  test("fails cleanly if a suspended AudioContext never resumes", async () => {
    const browser = createFakeBrowser();
    browser.contextState = "suspended";
    const neverResumes = deferred<void>();
    browser.resume = () => neverResumes.promise;
    const events = { ends: [] as BrowserMicrophoneEnd[] };
    startBrowserMicrophoneSession({
      baseUrl: "http://hub.test/vendor/serve-emu",
      device: DEVICE,
      environment: browser.environment,
      resumeTimeoutMs: 15,
      onEnd: (end) => events.ends.push(end),
    });
    await waitFor(() => events.ends.length === 1, "resume timeout");
    expect(events.ends).toEqual([
      { reason: "failed", error: "Could not start browser audio capture. Click to try again." },
    ]);
    expectReleased(browser);
  });

  test("resumes an interrupted AudioContext (WebKit) and times out if it never runs", async () => {
    const browser = createFakeBrowser();
    browser.contextState = "interrupted";
    const neverResumes = deferred<void>();
    let resumeCalls = 0;
    browser.resume = () => {
      resumeCalls++;
      return neverResumes.promise;
    };
    const ends: BrowserMicrophoneEnd[] = [];
    startBrowserMicrophoneSession({
      baseUrl: BASE_URL,
      device: DEVICE,
      environment: browser.environment,
      resumeTimeoutMs: 15,
      onEnd: (end) => ends.push(end),
    });
    await waitFor(() => ends.length === 1, "interrupted resume timeout");
    expect(resumeCalls).toBe(1);
    expect(ends).toEqual([
      { reason: "failed", error: "Could not start browser audio capture. Click to try again." },
    ]);
    expectReleased(browser);
  });

  test("times out and releases hardware if /ws/microphone never accepts the stream", async () => {
    const browser = createFakeBrowser();
    const ends: BrowserMicrophoneEnd[] = [];
    let streaming = 0;
    startBrowserMicrophoneSession({
      baseUrl: BASE_URL,
      device: DEVICE,
      environment: browser.environment,
      connectTimeoutMs: 15,
      onStreaming: () => streaming++,
      onEnd: (end) => ends.push(end),
    });
    await waitFor(() => ends.length === 1, "connect timeout");
    expect(streaming).toBe(0);
    expect(ends).toEqual([
      { reason: "failed", error: "Could not connect the browser microphone to the device." },
    ]);
    expect(browser.socket.closeCalls).toEqual([{ code: 1000, reason: "stopped" }]);
    expectReleased(browser);
  });

  test("reports CONNECT_FAILED (not CONNECTION_LOST) when an unaccepted socket closes after open", async () => {
    const browser = createFakeBrowser();
    const { events } = start(browser);
    await waitFor(() => browser.sockets.length === 1, "the socket");
    browser.socket.open();
    // Hub auth or single-device refusal closes 1008 immediately without sending mic-status or error.
    browser.socket.drop(1008, "Unauthorized");
    await settle();
    expect(events.streaming).toBe(0);
    expect(events.ends).toEqual([
      { reason: "failed", error: "Could not connect the browser microphone to the device." },
    ]);
    expectReleased(browser);
  });

  test("does not request a frame permission reload when getUserMedia or AudioContext is unsupported", async () => {
    // 1. Insecure framed page where featurePolicy blocks microphone.
    const insecure = createFakeBrowser();
    insecure.window.embed();
    insecure.document.permissionsPolicy = { allowsFeature: () => false };
    insecure.environment.isSecureContext = false;
    insecure.environment.navigator = {};
    const insecureEnds: BrowserMicrophoneEnd[] = [];
    startBrowserMicrophoneSession({
      baseUrl: BASE_URL,
      device: DEVICE,
      environment: insecure.environment,
      onEnd: (end) => insecureEnds.push(end),
    });
    await waitFor(() => insecureEnds.length === 1, "insecure page failure");
    expect(insecureEnds).toEqual([
      {
        reason: "failed",
        error: "Microphone capture needs a secure page. Open this page over HTTPS or on localhost.",
      },
    ]);
    expect(insecure.window.parentMessages).toEqual([]);
    expect(insecure.window.sessionStorage.getItem(FRAME_MIC_PERMISSION_REQUESTED_KEY)).toBeNull();

    // 2. Framed page lacking AudioContext where featurePolicy blocks microphone.
    const noAudio = createFakeBrowser();
    noAudio.window.embed();
    noAudio.document.permissionsPolicy = { allowsFeature: () => false };
    noAudio.environment.AudioContext = null;
    const noAudioEnds: BrowserMicrophoneEnd[] = [];
    startBrowserMicrophoneSession({
      baseUrl: BASE_URL,
      device: DEVICE,
      environment: noAudio.environment,
      onEnd: (end) => noAudioEnds.push(end),
    });
    await waitFor(() => noAudioEnds.length === 1, "no audio failure");
    expect(noAudioEnds).toEqual([
      { reason: "failed", error: "This browser does not support audio capture." },
    ]);
    expect(noAudio.window.parentMessages).toEqual([]);
    expect(noAudio.window.sessionStorage.getItem(FRAME_MIC_PERMISSION_REQUESTED_KEY)).toBeNull();
  });

  test("fires onClosed immediately without a socket and only after socket close once opened", async () => {
    // 1. Stopped before any socket exists -> onClosed fires synchronously inside stop().
    const preSocket = createFakeBrowser();
    const pendingGrant = deferred<FakeMediaStream>();
    preSocket.getUserMedia = () => pendingGrant.promise;
    let preClosed = 0;
    const preSession = startBrowserMicrophoneSession({
      baseUrl: BASE_URL,
      device: DEVICE,
      environment: preSocket.environment,
      onClosed: () => preClosed++,
    });
    await waitFor(() => preSocket.mediaRequests.length === 1, "getUserMedia call");
    preSession.stop();
    expect(preClosed).toBe(1);

    // 2. Stopped while socket is open -> onClosed waits until the socket close event arrives.
    const active = createFakeBrowser();
    let activeClosed = 0;
    let streaming = 0;
    const activeSession = startBrowserMicrophoneSession({
      baseUrl: BASE_URL,
      device: DEVICE,
      environment: active.environment,
      onStreaming: () => streaming++,
      onClosed: () => activeClosed++,
    });
    await waitFor(() => active.sockets.length === 1, "active socket");
    active.socket.open();
    acceptSocket(active);
    await waitFor(() => streaming === 1, "active streaming");
    activeSession.stop();
    expect(activeClosed).toBe(0);
    active.socket.drop(1000, "stopped");
    expect(activeClosed).toBe(1);
    // Repeated close events must not fire onClosed twice.
    active.socket.drop(1000, "stopped");
    expect(activeClosed).toBe(1);
  });

  test("a message that it does not know is ignored", async () => {
    const browser = createFakeBrowser();
    const { events } = await startStreaming(browser);
    const initialStatuses = events.statuses.length;
    browser.socket.emit("message", { data: "not json" });
    browser.socket.emit("message", { data: new ArrayBuffer(8) });
    browser.socket.message({ type: "frame" });
    expect(events.streaming).toBe(1);
    expect(events.statuses).toHaveLength(initialStatuses);
    expect(events.errors).toEqual([]);
    expect(events.ends).toEqual([]);
  });

  test("fails and releases capture before streaming when mic-status acknowledges a different device", async () => {
    const browser = createFakeBrowser();
    const { events } = start(browser, { device: "emulator-5556" });
    await waitFor(() => browser.sockets.length === 1, "the socket");
    browser.socket.open();
    acceptSocket(browser, "browser", "emulator-5554");
    await settle();

    expect(events.streaming).toBe(0);
    expect(events.statuses).toEqual([]);
    expect(browser.context.sources).toHaveLength(0);
    expect(browser.socket.binaryFrames).toHaveLength(0);
    expect(browser.socket.textFrames).toEqual(['{"type":"stop"}']);
    expect(browser.socket.closeCalls).toEqual([{ code: 1000, reason: "stopped" }]);
    expect(events.ends).toEqual([
      {
        reason: "failed",
        error: "The browser microphone connected to emulator-5554 instead of emulator-5556.",
      },
    ]);
    expectReleased(browser);
  });

  test("fails and releases capture when an explicit device is requested but mic-status omits serial", async () => {
    const browser = createFakeBrowser();
    const { events } = start(browser, { device: "emulator-5556" });
    await waitFor(() => browser.sockets.length === 1, "the socket");
    browser.socket.open();
    acceptSocket(browser, "browser", null);
    await settle();

    expect(events.streaming).toBe(0);
    expect(events.statuses).toEqual([]);
    expect(browser.context.sources).toHaveLength(0);
    expect(browser.socket.binaryFrames).toHaveLength(0);
    expect(events.ends).toEqual([
      {
        reason: "failed",
        error: "The browser microphone could not confirm connection to emulator-5556.",
      },
    ]);
    expectReleased(browser);
  });

  test("accepts any acknowledged serial when no explicit device was requested", async () => {
    const browser = createFakeBrowser();
    const { events } = start(browser, { device: null });
    await waitFor(() => browser.sockets.length === 1, "the socket");
    browser.socket.open();
    acceptSocket(browser, "browser", "emulator-5554");
    await waitFor(() => events.streaming === 1, "the stream");

    expect(events.statuses).toHaveLength(1);
    expect(events.ends).toEqual([]);
    expect(browser.context.sources).toHaveLength(1);
  });

  test("fails and releases capture if a subsequent mic-status reports a different device", async () => {
    const browser = createFakeBrowser();
    const { events } = await startStreaming(browser);
    const statusesBefore = events.statuses.length;
    acceptSocket(browser, "browser", "emulator-5556");

    expect(events.statuses).toHaveLength(statusesBefore);
    expect(events.ends).toEqual([
      {
        reason: "failed",
        error: "The browser microphone connected to emulator-5556 instead of emulator-5554.",
      },
    ]);
    expectReleased(browser);
  });
});

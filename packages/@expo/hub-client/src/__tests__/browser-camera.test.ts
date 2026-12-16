import { describe, expect, test } from "bun:test";

import { AndroidCameraChannel, type CameraSocket } from "../android-camera-socket";
import {
  BROWSER_CAMERA_BUSY,
  BROWSER_CAMERA_CONNECTION_LOST,
  BROWSER_CAMERA_ENCODE_FAILED,
  BROWSER_CAMERA_FRAME_BLOCKED,
  BROWSER_CAMERA_INSECURE,
  BROWSER_CAMERA_NO_ANSWER,
  BROWSER_CAMERA_NO_ENCODER,
  BROWSER_CAMERA_NOT_CONNECTED,
  BROWSER_CAMERA_NOT_FOUND,
  BROWSER_CAMERA_REFUSED,
  BROWSER_CAMERA_REFUSED_IN_FRAME,
  BROWSER_CAMERA_RETRY,
  BROWSER_CAMERA_TRACK_ENDED,
  BROWSER_CAMERA_UNSUPPORTED,
  type BrowserCameraEnd,
  type BrowserCameraSessionOptions,
  type BrowserCameraSessionState,
  browserCameraErrorMessage,
  cameraFrameIsPortrait,
  coverCrop,
  FRAME_CAMERA_PERMISSION_REQUESTED_KEY,
  startBrowserCameraSession,
} from "../browser-camera";
import {
  cameraRead,
  cameraStatus,
  createFakeBrowser,
  FAKE_JPEG,
  FakeChannel,
  FakeStream,
  type FakeBrowser,
  settle,
} from "./browser-camera-fakes";

const FRAME_MS = 1000 / 15;

function namedError(name: string, message = "browser detail") {
  const error = new Error(message);
  error.name = name;
  return error;
}

function begin(
  browser: FakeBrowser = createFakeBrowser(),
  channel = new FakeChannel(),
  ownerTimeoutMs?: number,
  extra: Partial<BrowserCameraSessionOptions> = {},
) {
  const states: BrowserCameraSessionState[] = [];
  const errors: string[] = [];
  const ends: BrowserCameraEnd[] = [];
  const session = startBrowserCameraSession({
    channel,
    environment: browser.environment,
    ownerTimeoutMs,
    onState: (state) => states.push(state),
    onError: (message) => errors.push(message),
    onEnd: (end) => ends.push(end),
    ...extra,
  });
  return { session, browser, channel, states, errors, ends };
}

/** A session that owns the feed while an app has the camera open. */
async function streaming(
  options: {
    rotation?: 0 | 1 | 2 | 3 | null;
    fallbackPortrait?: BrowserCameraSessionOptions["fallbackPortrait"];
  } = {},
) {
  const run = begin(createFakeBrowser(), new FakeChannel(), undefined, {
    fallbackPortrait: options.fallbackPortrait,
  });
  await settle();
  // An explicit `rotation: null` must reach the session as an unknown rotation.
  const rotation = "rotation" in options ? (options.rotation ?? null) : 1;
  run.channel.status(cameraRead({ physicalRotation: rotation }), true);
  await settle();
  return run;
}

/** A real `AndroidCameraChannel` over a scripted socket, so tests drive the wire messages. */
function scriptedChannel() {
  const sent: (string | Uint8Array)[] = [];
  const listeners = new Map<string, ((event: any) => void)[]>();
  const socket = {
    readyState: 0,
    bufferedAmount: 0,
    binaryType: "blob",
    send(data: string | Uint8Array) {
      sent.push(data);
    },
    close() {
      this.readyState = 3;
    },
    addEventListener(type: string, listener: (event: any) => void) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    open() {
      this.readyState = 1;
      for (const listener of listeners.get("open") ?? []) listener({});
    },
    message(value: object) {
      for (const listener of listeners.get("message") ?? []) {
        listener({ data: JSON.stringify(value) });
      }
    },
    status(owner: boolean, overrides: Record<string, unknown> = {}) {
      this.message({
        type: "camera-status",
        camera: { supported: true, ...cameraStatus(overrides) },
        owner,
      });
    },
  };
  const channel = new AndroidCameraChannel({
    baseUrl: "http://localhost:3300",
    device: "emulator-5554",
    imageUrl: () => "img",
    WebSocket: class {
      constructor() {
        return socket as CameraSocket;
      }
    } as never,
  });
  const texts = () => sent.filter((data): data is string => typeof data === "string");
  return { sent, texts, socket, channel };
}

/** A session on a real channel, with recorders. */
function startOn(channel: AndroidCameraChannel) {
  const browser = createFakeBrowser();
  const states: BrowserCameraSessionState[] = [];
  const errors: string[] = [];
  const ends: BrowserCameraEnd[] = [];
  const session = startBrowserCameraSession({
    channel,
    environment: browser.environment,
    onState: (state) => states.push(state),
    onError: (message) => errors.push(message),
    onEnd: (end) => ends.push(end),
  });
  return { session, browser, states, errors, ends };
}

describe("browserCameraErrorMessage", () => {
  for (const [name, expected] of [
    ["NotAllowedError", BROWSER_CAMERA_REFUSED],
    ["SecurityError", BROWSER_CAMERA_REFUSED],
    ["NotFoundError", BROWSER_CAMERA_NOT_FOUND],
    ["OverconstrainedError", BROWSER_CAMERA_NOT_FOUND],
    ["NotReadableError", BROWSER_CAMERA_BUSY],
  ] as const) {
    test(`${name} explains what the user can do`, () => {
      expect(browserCameraErrorMessage(namedError(name))).toBe(expected);
    });
  }

  test("another error shows its own message, and an empty one asks for a retry", () => {
    expect(browserCameraErrorMessage(namedError("AbortError", "aborted"))).toBe("aborted");
    expect(browserCameraErrorMessage(namedError("AbortError", ""))).toBe(BROWSER_CAMERA_RETRY);
    expect(browserCameraErrorMessage("NotAllowedError")).toBe(BROWSER_CAMERA_RETRY);
    expect(browserCameraErrorMessage(undefined)).toBe(BROWSER_CAMERA_RETRY);
  });
});

describe("frame geometry", () => {
  test("a 4:3 video fills the 4:3 frame with no crop", () => {
    expect(coverCrop(1280, 960, 1280, 960)).toEqual({ sx: 0, sy: 0, sw: 1280, sh: 960 });
    expect(coverCrop(640, 480, 1280, 960)).toEqual({ sx: 0, sy: 0, sw: 640, sh: 480 });
  });

  test("a 16:9 video loses its sides, never gets bars", () => {
    expect(coverCrop(1920, 1080, 1280, 960)).toEqual({ sx: 240, sy: 0, sw: 1440, sh: 1080 });
  });

  test("the portrait region takes a 3:4 cut from the centre", () => {
    expect(coverCrop(1280, 960, 720, 960)).toEqual({ sx: 280, sy: 0, sw: 720, sh: 960 });
  });

  test("rotations 0 and 2 are portrait, 1 and 3 landscape, and unknown uses the fallback", () => {
    expect([0, 1, 2, 3, null].map((value) => cameraFrameIsPortrait(value as never))).toEqual([
      true,
      false,
      true,
      false,
      true,
    ]);
    expect([0, 1, 2, 3, null].map((value) => cameraFrameIsPortrait(value as never, false))).toEqual(
      [true, false, true, false, false],
    );
    expect(cameraFrameIsPortrait(null, true)).toBe(true);
  });
});

describe("getUserMedia", () => {
  test("asks for 1280×960 at 15 fps and no audio", async () => {
    const run = begin();
    await settle();
    expect(run.browser.constraints).toEqual([
      {
        video: { width: { ideal: 1280 }, height: { ideal: 960 }, frameRate: { ideal: 15 } },
        audio: false,
      },
    ]);
    expect(run.states).toEqual(["requesting"]);
    expect(run.channel.sent).toEqual(["start"]);
    run.session.stop();
  });

  test("calls back only after it returns", () => {
    const states: string[] = [];
    startBrowserCameraSession({
      channel: new FakeChannel(),
      environment: createFakeBrowser().environment,
      onState: (state) => states.push(state),
    });
    expect(states).toEqual([]);
  });

  for (const [name, expected] of [
    ["NotAllowedError", BROWSER_CAMERA_REFUSED],
    ["NotFoundError", BROWSER_CAMERA_NOT_FOUND],
    ["NotReadableError", BROWSER_CAMERA_BUSY],
  ] as const) {
    test(`${name} ends the session with its message and sends nothing`, async () => {
      const browser = createFakeBrowser();
      browser.getUserMedia = async () => {
        throw namedError(name);
      };
      const run = begin(browser);
      await settle();
      expect(run.ends).toEqual([{ reason: "failed", error: expected }]);
      expect(run.channel.sent).toEqual([]);
      expect(browser.pagehide.listenerCount("pagehide")).toBe(0);
    });
  }

  test("a browser without a camera API, or an insecure page, says why", async () => {
    const insecure = begin(createFakeBrowser({ withMedia: false, secure: false }));
    const plain = begin(createFakeBrowser({ withMedia: false }));
    await settle();
    expect(insecure.ends[0]?.error).toBe(BROWSER_CAMERA_INSECURE);
    expect(plain.ends[0]?.error).toBe(BROWSER_CAMERA_UNSUPPORTED);
  });

  test("a closed channel fails before the permission prompt", async () => {
    const channel = new FakeChannel();
    channel.closed = true;
    const run = begin(createFakeBrowser(), channel);
    await settle();
    expect(run.ends[0]?.error).toBe(BROWSER_CAMERA_NOT_CONNECTED);
    expect(run.browser.constraints).toEqual([]);
  });

  test("a camera that arrives after stop() is released at once", async () => {
    const browser = createFakeBrowser();
    let resolve!: (stream: typeof browser.stream) => void;
    browser.getUserMedia = () => new Promise((done) => (resolve = done));
    const run = begin(browser);
    await settle();
    run.session.stop();
    expect(run.ends).toEqual([{ reason: "stopped", error: null }]);
    resolve(browser.stream);
    await settle();
    expect(browser.track.stops).toBe(1);
    expect(run.channel.sent).toEqual([]);
    expect(run.ends).toHaveLength(1);
  });

  test("a track that already ended fails the session", async () => {
    const browser = createFakeBrowser();
    browser.track.readyState = "ended";
    const run = begin(browser);
    await settle();
    expect(run.ends[0]?.error).toBe(BROWSER_CAMERA_TRACK_ENDED);
  });

  test("a canvas with no 2D context fails and releases the camera", async () => {
    const browser = createFakeBrowser();
    const original = browser.environment.document!.createElement;
    browser.environment.document!.createElement = ((tag: "canvas") => {
      const element = original(tag);
      (element as unknown as { contextAvailable: boolean }).contextAvailable = false;
      return element;
    }) as never;
    const run = begin(browser);
    await settle();
    expect(run.ends[0]?.error).toBe(BROWSER_CAMERA_NO_ENCODER);
    expect(browser.track.stops).toBe(1);
  });

  test("a video that cannot play fails with the browser's reason", async () => {
    const browser = createFakeBrowser();
    const original = browser.environment.document!.createElement;
    browser.environment.document!.createElement = ((tag: "video") => {
      const element = original(tag) as unknown as { playImpl: () => Promise<void> };
      element.playImpl = async () => {
        throw namedError("NotAllowedError");
      };
      return element;
    }) as never;
    const run = begin(browser);
    await settle();
    expect(run.ends[0]?.error).toBe(BROWSER_CAMERA_REFUSED);
    expect(browser.track.stops).toBe(1);
  });
});

describe("permission policy in an embedded preview", () => {
  test("a frame policy that blocks the camera asks the embedding page and fails at once", async () => {
    const browser = createFakeBrowser({ framed: true });
    browser.policy = { allowsFeature: (feature) => feature !== "camera" };
    const run = begin(browser);
    await settle();
    expect(run.ends[0]?.error).toBe(BROWSER_CAMERA_FRAME_BLOCKED);
    expect(browser.constraints).toEqual([]);
    expect(browser.parent?.messages).toEqual([
      { type: "serve-sim:permission-request", permission: "camera" },
    ]);
    expect(browser.storage.get(FRAME_CAMERA_PERMISSION_REQUESTED_KEY)).toBe("1");
  });

  test("a refusal in a frame with no policy API asks the embedding page", async () => {
    const browser = createFakeBrowser({ framed: true });
    browser.getUserMedia = async () => {
      throw namedError("NotAllowedError");
    };
    const run = begin(browser);
    await settle();
    expect(run.ends[0]?.error).toBe(BROWSER_CAMERA_REFUSED_IN_FRAME);
    expect(browser.parent?.messages).toHaveLength(1);
  });

  test("a refusal in a frame whose policy allows the camera came from site settings", async () => {
    const browser = createFakeBrowser({ framed: true });
    browser.policy = { allowsFeature: () => true };
    browser.getUserMedia = async () => {
      throw namedError("NotAllowedError");
    };
    const run = begin(browser);
    await settle();
    expect(run.ends[0]?.error).toBe(BROWSER_CAMERA_REFUSED);
    expect(browser.parent?.messages).toEqual([]);
  });

  test("a page that is not framed never asks a parent", async () => {
    const browser = createFakeBrowser();
    browser.getUserMedia = async () => {
      throw namedError("NotAllowedError");
    };
    const run = begin(browser);
    await settle();
    expect(run.ends[0]?.error).toBe(BROWSER_CAMERA_REFUSED);
    expect(browser.storage.size).toBe(0);
  });
});

describe("ownership", () => {
  test("encodes nothing before the backend gives this page the feed", async () => {
    const run = begin();
    await settle();
    await run.browser.clock.advance(1000);
    expect(run.browser.canvases[0]!.encodes).toEqual([]);
    expect(run.channel.frames).toEqual([]);
    run.channel.status(cameraRead({ source: "image" }), false);
    await run.browser.clock.advance(1000);
    expect(run.channel.frames).toEqual([]);
    expect(run.ends).toEqual([]);
    run.session.stop();
  });

  test("the first owner status starts the feed", async () => {
    const run = await streaming();
    expect(run.states).toEqual(["requesting", "streaming"]);
    expect(run.channel.frames).toEqual([FAKE_JPEG]);
    expect(run.browser.canvases[0]!.encodes[0]).toEqual({ type: "image/jpeg", quality: 0.6 });
    run.session.stop();
  });

  test("no answer to start fails after the timeout and sends stop when start already went on the wire", async () => {
    const run = begin(createFakeBrowser(), new FakeChannel(), 5000);
    await settle();
    await run.browser.clock.advance(4999);
    expect(run.ends).toEqual([]);
    await run.browser.clock.advance(1);
    expect(run.ends).toEqual([{ reason: "failed", error: BROWSER_CAMERA_NO_ANSWER }]);
    expect(run.channel.sent).toEqual(["start", "stop"]);
    expect(run.browser.track.stops).toBe(1);
  });

  for (const code of [
    "live-unsupported",
    "emulator-restart-required",
    "bad-message",
    "unavailable",
    "forbidden-origin",
    "device-unavailable",
    "not-emulator",
    "reload-failed",
  ]) {
    test(`a ${code} refusal of start ends the session with the backend's message`, async () => {
      const run = begin();
      await settle();
      run.channel.error(code, `message for ${code}`);
      expect(run.ends).toEqual([{ reason: "failed", error: `message for ${code}` }]);
      expect(run.channel.sent).toEqual(["start"]);
      expect(run.browser.track.stops).toBe(1);
      expect(run.browser.clock.pending()).toBe(0);
    });
  }

  for (const reason of ["replaced", "stopped", "shutdown"] as const) {
    test(`camera-stopped ${reason} ends the feed and sends no stop`, async () => {
      const run = await streaming();
      run.channel.stopped(reason);
      expect(run.ends).toHaveLength(1);
      expect(run.ends[0]?.reason).toBe(reason);
      expect(run.ends[0]?.error).toContain("browser camera stopped");
      expect(run.channel.sent).toEqual(["start"]);
      expect(run.browser.track.stops).toBe(1);
      const before = run.browser.canvases[0]!.encodes.length;
      await run.browser.clock.advance(1000);
      expect(run.browser.canvases[0]!.encodes.length).toBe(before);
    });
  }

  test("an owner: false status after ownership ends the feed as replaced", async () => {
    const run = await streaming();
    run.channel.status(cameraRead({ source: "image" }), false);
    expect(run.ends[0]?.reason).toBe("replaced");
    expect(run.channel.sent).toEqual(["start"]);
    expect(run.browser.track.stops).toBe(1);
  });

  test("bad-frame and reload-failed go to onError and the feed goes on", async () => {
    const run = await streaming();
    run.channel.error("bad-frame", "bad frame");
    run.channel.error("reload-failed", "reload failed");
    run.channel.error("not-owner", "ignored");
    expect(run.errors).toEqual(["bad frame", "reload failed"]);
    expect(run.ends).toEqual([]);
    await run.browser.clock.advance(FRAME_MS);
    expect(run.channel.frames.length).toBe(2);
    run.session.stop();
  });

  test("a socket close ends the feed with the refusal or a connection message", async () => {
    const run = await streaming();
    run.channel.close(1006);
    expect(run.ends).toEqual([{ reason: "failed", error: BROWSER_CAMERA_CONNECTION_LOST }]);
    expect(run.browser.track.stops).toBe(1);

    const refused = begin();
    await settle();
    refused.channel.close(1008, { code: "not-emulator", message: "needs an emulator" });
    expect(refused.ends[0]?.error).toBe("needs an emulator");
  });
});

describe("stop", () => {
  test("stop() disables an owned feed, releases tracks once, and is idempotent", async () => {
    const run = await streaming();
    run.session.stop();
    run.session.stop();
    expect(run.channel.sent).toEqual(["start", "stop"]);
    expect(run.browser.track.stops).toBe(1);
    expect(run.browser.track.listenerCount("ended")).toBe(0);
    expect(run.browser.videos[0]!.srcObject).toBeNull();
    expect(run.ends).toEqual([{ reason: "stopped", error: null }]);
    expect(run.browser.clock.pending()).toBe(0);
  });

  test("stop() after start but before ownership still sends stop", async () => {
    const run = begin();
    await settle();
    run.session.stop();
    expect(run.channel.sent).toEqual(["start", "stop"]);
  });

  test("release() ends the feed without a Disable", async () => {
    const run = await streaming();
    run.session.release();
    expect(run.channel.sent).toEqual(["start"]);
    expect(run.browser.track.stops).toBe(1);
    expect(run.ends).toEqual([{ reason: "stopped", error: null }]);
  });

  test("pagehide stops the feed and disables it", async () => {
    const run = await streaming();
    run.browser.pagehide.emit("pagehide");
    expect(run.channel.sent).toEqual(["start", "stop"]);
    expect(run.browser.track.stops).toBe(1);
    expect(run.browser.pagehide.listenerCount("pagehide")).toBe(0);
  });

  test("an ended track fails the feed and disables it, so the app shows no frozen frame", async () => {
    const run = await streaming();
    run.browser.track.emit("ended");
    expect(run.ends).toEqual([{ reason: "failed", error: BROWSER_CAMERA_TRACK_ENDED }]);
    expect(run.channel.sent).toEqual(["start", "stop"]);
  });

  test("a stop during an encode drops the late frame", async () => {
    const run = begin();
    await settle();
    const canvas = run.browser.canvases[0]!;
    canvas.holdEncodes = true;
    run.channel.status(cameraRead(), true);
    await settle();
    expect(canvas.encodes).toHaveLength(1);
    run.session.stop();
    canvas.finishEncode();
    await settle();
    expect(run.channel.frames).toEqual([]);
  });
});

describe("encode loop", () => {
  test("sends at most 15 frames per second", async () => {
    const run = await streaming();
    await run.browser.clock.advance(1000);
    // The first frame at 0 ms, then one every 1000/15 ms.
    expect(run.channel.frames.length).toBe(16);
    await run.browser.clock.advance(2000);
    expect(run.channel.frames.length).toBe(46);
    run.session.stop();
  });

  test("a slow encode delays the next frame instead of stacking frames", async () => {
    const run = begin();
    await settle();
    const canvas = run.browser.canvases[0]!;
    canvas.holdEncodes = true;
    run.channel.status(cameraRead(), true);
    await settle();
    await run.browser.clock.advance(500);
    expect(canvas.encodes).toHaveLength(1);
    canvas.holdEncodes = false;
    canvas.finishEncode();
    await settle();
    expect(run.channel.frames).toHaveLength(1);
    // The encode took longer than one frame, so the next one starts at once.
    await run.browser.clock.advance(0);
    expect(canvas.encodes).toHaveLength(2);
    run.session.stop();
  });

  test("reuses one 1280×960 canvas and never resizes it per frame", async () => {
    const run = await streaming();
    await run.browser.clock.advance(1000);
    expect(run.browser.canvases).toHaveLength(1);
    const canvas = run.browser.canvases[0]!;
    expect(canvas.width).toBe(1280);
    expect(canvas.height).toBe(960);
    expect(canvas.widthWrites).toBe(1);
    run.session.stop();
  });

  test("landscape draws the full 4:3 frame", async () => {
    const run = await streaming({ rotation: 1 });
    expect(run.browser.canvases[0]!.context.draws[0]).toEqual({
      source: [0, 0, 1280, 960],
      target: [0, 0, 1280, 960],
    });
    run.session.stop();
  });

  test("portrait draws a 3:4 cut into the left 720×960 and blacks out the rest once", async () => {
    const run = await streaming({ rotation: 0 });
    const context = run.browser.canvases[0]!.context;
    expect(context.draws[0]).toEqual({ source: [280, 0, 720, 960], target: [0, 0, 720, 960] });
    // One fill at setup, one at the switch to portrait.
    expect(context.fills).toEqual([
      [0, 0, 1280, 960],
      [0, 0, 1280, 960],
    ]);
    await run.browser.clock.advance(1000);
    expect(context.fills).toHaveLength(2);
    run.channel.status(cameraRead({ physicalRotation: 3 }), true);
    await run.browser.clock.advance(FRAME_MS);
    expect(context.draws.at(-1)).toEqual({
      source: [0, 0, 1280, 960],
      target: [0, 0, 1280, 960],
    });
    run.session.stop();
  });

  test("skips the encode while the socket holds more than 512 KiB", async () => {
    const run = await streaming();
    const canvas = run.browser.canvases[0]!;
    run.channel.bufferedAmount = 512 * 1024 + 1;
    const before = canvas.encodes.length;
    await run.browser.clock.advance(1000);
    expect(canvas.encodes.length).toBe(before);
    expect(run.channel.frames).toHaveLength(1);
    run.channel.bufferedAmount = 512 * 1024;
    await run.browser.clock.advance(FRAME_MS);
    expect(run.channel.frames).toHaveLength(2);
    run.session.stop();
  });

  test("a video with no frame yet encodes nothing and keeps the loop", async () => {
    const run = begin();
    await settle();
    run.browser.videos[0]!.readyState = 1;
    run.channel.status(cameraRead(), true);
    await run.browser.clock.advance(1000);
    expect(run.browser.canvases[0]!.encodes).toEqual([]);
    run.browser.videos[0]!.readyState = 4;
    await run.browser.clock.advance(FRAME_MS);
    expect(run.channel.frames).toHaveLength(1);
    run.session.stop();
  });

  test("an encode that returns no blob fails the feed", async () => {
    const run = begin();
    await settle();
    run.browser.canvases[0]!.encodeResult = () => null;
    run.channel.status(cameraRead(), true);
    await settle();
    expect(run.ends).toEqual([{ reason: "failed", error: BROWSER_CAMERA_ENCODE_FAILED }]);
  });

  test("a frame send on a closed socket fails the feed", async () => {
    const run = await streaming();
    run.channel.sendResult = "closed";
    await run.browser.clock.advance(FRAME_MS);
    expect(run.ends).toEqual([{ reason: "failed", error: BROWSER_CAMERA_CONNECTION_LOST }]);
  });
});

describe("inUse", () => {
  test("no encode while no app has a camera open, and no timer either", async () => {
    const run = begin();
    await settle();
    run.channel.status(cameraRead({ inUse: false, activeCameras: [] }), true);
    await settle();
    expect(run.states).toEqual(["requesting", "waiting"]);
    await run.browser.clock.advance(5000);
    expect(run.browser.canvases[0]!.encodes).toEqual([]);
    expect(run.browser.clock.pending()).toBe(0);
    expect(run.browser.videos[0]!.playing).toBe(false);
    run.session.stop();
  });

  test("pauses when inUse becomes false and resumes when it becomes true", async () => {
    const run = await streaming();
    run.channel.status(cameraRead({ inUse: false }), true);
    await settle();
    const sent = run.channel.frames.length;
    await run.browser.clock.advance(3000);
    expect(run.channel.frames.length).toBe(sent);
    expect(run.browser.videos[0]!.playing).toBe(false);
    run.channel.status(cameraRead({ inUse: true }), true);
    await settle();
    expect(run.channel.frames.length).toBe(sent + 1);
    expect(run.browser.videos[0]!.playing).toBe(true);
    expect(run.states).toEqual(["requesting", "streaming", "waiting", "streaming"]);
    run.session.stop();
  });

  test("null inUse (unknown) encodes, as the backend applies such frames", async () => {
    const run = begin();
    await settle();
    run.channel.status(cameraRead({ inUse: null }), true);
    await settle();
    expect(run.channel.frames).toHaveLength(1);
    expect(run.states.at(-1)).toBe("streaming");
    run.session.stop();
  });

  test("a pause during an encode drops that frame, and a resume starts one loop", async () => {
    const run = begin();
    await settle();
    const canvas = run.browser.canvases[0]!;
    canvas.holdEncodes = true;
    run.channel.status(cameraRead(), true);
    await settle();
    run.channel.status(cameraRead({ inUse: false }), true);
    canvas.finishEncode();
    await settle();
    expect(run.channel.frames).toEqual([]);
    canvas.holdEncodes = false;
    run.channel.status(cameraRead({ inUse: true }), true);
    run.channel.status(cameraRead({ inUse: true }), true);
    await run.browser.clock.advance(1000);
    expect(run.channel.frames.length).toBe(16);
    run.session.stop();
  });

  test("repeated status messages never start a second loop", async () => {
    const run = await streaming();
    for (let index = 0; index < 5; index++) run.channel.status(cameraRead(), true);
    await run.browser.clock.advance(1000);
    expect(run.channel.frames.length).toBe(16);
    run.session.stop();
  });
});

describe("adversarial races", () => {
  test("owner loss during an in-flight toBlob drops the late frame and sends no stop", async () => {
    for (const evict of [
      (channel: FakeChannel) => channel.stopped("replaced"),
      (channel: FakeChannel) => channel.status(cameraRead({ source: "image" }), false),
    ]) {
      const run = begin();
      await settle();
      const canvas = run.browser.canvases[0]!;
      canvas.holdEncodes = true;
      run.channel.status(cameraRead(), true);
      await settle();
      expect(canvas.encodes).toHaveLength(1);

      evict(run.channel);
      expect(run.ends).toHaveLength(1);
      expect(run.ends[0]?.reason).toBe("replaced");
      expect(run.browser.track.stops).toBe(1);
      expect(run.channel.sent).toEqual(["start"]);

      canvas.finishEncode();
      await settle();
      await run.browser.clock.advance(1000);
      expect(run.channel.frames).toEqual([]);
      expect(run.channel.sent).toEqual(["start"]);
      expect(run.ends).toHaveLength(1);
      expect(run.browser.clock.pending()).toBe(0);
    }
  });

  test("socket close during an in-flight toBlob drops the late frame and cleans up once", async () => {
    const run = begin();
    await settle();
    const canvas = run.browser.canvases[0]!;
    canvas.holdEncodes = true;
    run.channel.status(cameraRead(), true);
    await settle();
    expect(canvas.encodes).toHaveLength(1);

    run.channel.close(1006);
    expect(run.ends).toEqual([{ reason: "failed", error: BROWSER_CAMERA_CONNECTION_LOST }]);
    expect(run.browser.track.stops).toBe(1);

    canvas.finishEncode();
    await settle();
    await run.browser.clock.advance(1000);
    expect(run.channel.frames).toEqual([]);
    expect(run.ends).toHaveLength(1);
    expect(run.browser.clock.pending()).toBe(0);
  });

  test("a burst of camera-status messages flipping inUse during an encode keeps one loop or stays paused", async () => {
    // Burst ending in inUse: false drops the in-flight frame and schedules nothing.
    const pausedRun = begin();
    await settle();
    const pausedCanvas = pausedRun.browser.canvases[0]!;
    pausedCanvas.holdEncodes = true;
    pausedRun.channel.status(cameraRead({ inUse: true }), true);
    await settle();
    for (let index = 0; index < 10; index++) {
      pausedRun.channel.status(cameraRead({ inUse: false }), true);
      pausedRun.channel.status(cameraRead({ inUse: true }), true);
    }
    pausedRun.channel.status(cameraRead({ inUse: false }), true);
    pausedCanvas.finishEncode();
    await settle();
    await pausedRun.browser.clock.advance(1000);
    expect(pausedRun.channel.frames).toEqual([]);
    expect(pausedRun.browser.clock.pending()).toBe(0);
    expect(pausedRun.browser.videos[0]!.pauses).toBe(pausedRun.browser.videos[0]!.plays);
    expect(pausedRun.states.at(-1)).toBe("waiting");
    pausedRun.session.stop();

    // Burst ending in inUse: true never spawns a second concurrent encode loop.
    const resumedRun = begin();
    await settle();
    const resumedCanvas = resumedRun.browser.canvases[0]!;
    resumedCanvas.holdEncodes = true;
    resumedRun.channel.status(cameraRead({ inUse: true }), true);
    await settle();
    for (let index = 0; index < 10; index++) {
      resumedRun.channel.status(cameraRead({ inUse: false }), true);
      resumedRun.channel.status(cameraRead({ inUse: true }), true);
    }
    resumedCanvas.holdEncodes = false;
    resumedCanvas.finishEncode();
    await settle();
    await resumedRun.browser.clock.advance(1000);
    expect(resumedRun.channel.frames.length).toBeLessThanOrEqual(16);
    expect(resumedRun.states.at(-1)).toBe("streaming");
    resumedRun.session.stop();
  });

  test("live-unsupported during streaming (gRPC UNIMPLEMENTED) surfaces that error instead of disabled", async () => {
    const run = await streaming();
    run.channel.error(
      "live-unsupported",
      "This emulator version cannot change its camera source while it runs. Update the Android Emulator to 36.6.11 or later.",
    );
    run.channel.stopped("stopped");
    expect(run.ends).toEqual([
      {
        reason: "failed",
        error:
          "This emulator version cannot change its camera source while it runs. Update the Android Emulator to 36.6.11 or later.",
      },
    ]);
    expect(run.channel.sent).toEqual(["start"]);
    expect(run.browser.track.stops).toBe(1);
  });
});

describe("review round 2", () => {
  test("a camera-stopped before this session owns the feed belongs to an earlier session", async () => {
    const run = begin();
    await settle();
    expect(run.channel.sent).toEqual(["start"]);
    // LLP 0008 sends `camera-stopped` only to the owner, and this session is not the owner yet.
    run.channel.stopped("replaced");
    run.channel.stopped("stopped");
    expect(run.ends).toEqual([]);
    run.channel.status(cameraRead(), true);
    await settle();
    expect(run.states.at(-1)).toBe("streaming");
    expect(run.channel.frames.length).toBeGreaterThan(0);
    run.session.stop();
  });

  test("a shutdown before this session owns the feed still ends it", async () => {
    const run = begin();
    await settle();
    run.channel.stopped("shutdown");
    expect(run.ends).toEqual([
      {
        reason: "shutdown",
        error: "The browser camera stopped because the device session ended.",
      },
    ]);
  });

  test("a socket refusal during the permission prompt ends the session with its reason", async () => {
    const browser = createFakeBrowser();
    let grant!: (stream: typeof browser.stream) => void;
    browser.getUserMedia = () =>
      new Promise((resolve) => {
        grant = resolve;
      });
    const run = begin(browser);
    await settle();
    expect(run.states).toEqual(["requesting"]);
    run.channel.close(1008, { code: "forbidden-origin", message: "origin refused" });
    expect(run.ends).toEqual([{ reason: "failed", error: "origin refused" }]);
    grant(browser.stream);
    await settle();
    expect(browser.track.stops).toBe(1);
    expect(run.channel.sent).toEqual([]);
  });

  test("a status that arrives before start is sent does not start the feed", async () => {
    const browser = createFakeBrowser();
    let grant!: (stream: typeof browser.stream) => void;
    browser.getUserMedia = () =>
      new Promise((resolve) => {
        grant = resolve;
      });
    const run = begin(browser);
    await settle();
    // The socket can still own the feed from an earlier session on this page.
    run.channel.status(cameraRead(), true);
    run.channel.error("live-unsupported");
    expect(run.states).toEqual(["requesting"]);
    expect(run.ends).toEqual([]);
    grant(browser.stream);
    await settle();
    expect(run.channel.sent).toEqual(["start"]);
    run.session.stop();
  });

  test("the owner timer exists before start, so a close inside start leaves no timer", async () => {
    const browser = createFakeBrowser();
    const channel = new FakeChannel();
    channel.start = () => {
      channel.sent.push("start");
      channel.close();
    };
    const run = begin(browser, channel);
    await settle();
    expect(run.ends).toEqual([{ reason: "failed", error: BROWSER_CAMERA_CONNECTION_LOST }]);
    expect(browser.clock.pending()).toBe(0);
  });

  test("emulator-restart-required after this page owns the feed also ends it with no stop", async () => {
    const run = await streaming();
    run.channel.error("emulator-restart-required", "restart");
    run.channel.stopped("stopped");
    expect(run.ends).toEqual([{ reason: "failed", error: "restart" }]);
    expect(run.channel.sent).toEqual(["start"]);
  });

  test("portrait to landscape needs no fill, because a landscape frame covers the canvas", async () => {
    const run = await streaming({ rotation: 0 });
    const context = run.browser.canvases[0]!.context;
    // One fill at setup, one at the switch to portrait.
    expect(context.fills).toHaveLength(2);
    run.channel.status(cameraRead({ physicalRotation: 1 }), true);
    await settle();
    expect(context.fills).toHaveLength(2);
    run.channel.status(cameraRead({ physicalRotation: 2 }), true);
    await settle();
    expect(context.fills).toHaveLength(3);
    run.session.stop();
  });
});

describe("review round 3", () => {
  test("cross-realm DOMException-like errors match structurally without instanceof Error", () => {
    expect(browserCameraErrorMessage({ name: "NotAllowedError", message: "denied" })).toBe(
      BROWSER_CAMERA_REFUSED,
    );
    expect(browserCameraErrorMessage({ name: "NotFoundError", message: "missing" })).toBe(
      BROWSER_CAMERA_NOT_FOUND,
    );
    expect(browserCameraErrorMessage({ name: "NotReadableError", message: "busy" })).toBe(
      BROWSER_CAMERA_BUSY,
    );
    expect(browserCameraErrorMessage({ name: "OtherError", message: "cross-realm detail" })).toBe(
      "cross-realm detail",
    );
    expect(browserCameraErrorMessage({ name: "OtherError", message: "" })).toBe(
      BROWSER_CAMERA_RETRY,
    );
  });

  test("rejects a zero-track MediaStream cleanly", async () => {
    const browser = createFakeBrowser();
    browser.getUserMedia = async () => new FakeStream([]);
    const run = begin(browser);
    await settle();
    expect(run.ends).toEqual([{ reason: "failed", error: BROWSER_CAMERA_TRACK_ENDED }]);
    expect(run.channel.sent).toEqual([]);
  });

  test("pre-attach failure cancels pending start without stop; post-wire track loss sends stop", async () => {
    // Pre-attach: start is queued, not yet on the wire -> track loss cancels without sending stop.
    const preAttachChannel = new FakeChannel();
    preAttachChannel.attached = false;
    const preAttach = begin(createFakeBrowser(), preAttachChannel, 5000);
    await settle();
    expect(preAttachChannel.pendingStart).toBe(true);
    expect(preAttachChannel.sent).toEqual([]);
    preAttach.browser.track.emit("ended");
    expect(preAttach.ends).toEqual([{ reason: "failed", error: BROWSER_CAMERA_TRACK_ENDED }]);
    expect(preAttachChannel.pendingStart).toBe(false);
    expect(preAttachChannel.sent).toEqual([]);

    // Post-wire before ownership: start went on the wire -> track loss sends stop to prevent leak.
    const postWire = begin();
    await settle();
    expect(postWire.channel.sent).toEqual(["start"]);
    postWire.browser.track.emit("ended");
    expect(postWire.ends).toEqual([{ reason: "failed", error: BROWSER_CAMERA_TRACK_ENDED }]);
    expect(postWire.channel.sent).toEqual(["start", "stop"]);
  });

  test("ignores a pre-stop owner:true status while channel holds start for stop release", async () => {
    const channel = new FakeChannel();
    channel.awaitingStopRelease = true;
    const run = begin(createFakeBrowser(), channel);
    await settle();
    expect(channel.pendingStart).toBe(true);
    expect(channel.sent).toEqual([]);

    // Stale pre-stop status with owner: true must not claim ownership or encode.
    channel.status(cameraRead({ inUse: true }), true);
    await settle();
    expect(run.states).toEqual(["requesting"]);
    expect(channel.frames).toEqual([]);

    // Stop release clears pendingStart and dispatches start; real owner: true starts streaming.
    channel.awaitingStopRelease = false;
    channel.pendingStart = false;
    channel.sent.push("start");
    channel.stopped("stopped");
    expect(run.ends).toEqual([]);
    channel.status(cameraRead({ inUse: true }), true);
    await settle();
    expect(run.states).toEqual(["requesting", "streaming"]);
    expect(channel.frames).toEqual([FAKE_JPEG]);
    run.session.stop();
  });

  test("resume waits for video.play() before encoding and fails on non-AbortError play rejections", async () => {
    const run = await streaming();
    const video = run.browser.videos[0]!;
    const canvas = run.browser.canvases[0]!;
    run.channel.status(cameraRead({ inUse: false }), true);
    await settle();
    const encodesBeforeResume = canvas.encodes.length;

    let resolvePlay!: () => void;
    video.playImpl = () => new Promise<void>((resolve) => (resolvePlay = resolve));
    run.channel.status(cameraRead({ inUse: true }), true);
    await settle();
    // Must not encode a stale pre-pause frame before play() resolves.
    expect(canvas.encodes.length).toBe(encodesBeforeResume);

    resolvePlay();
    await settle();
    expect(canvas.encodes.length).toBe(encodesBeforeResume + 1);

    // AbortError on resume play() is retried, not fatal.
    run.channel.status(cameraRead({ inUse: false }), true);
    await settle();
    video.playImpl = async () => {
      throw namedError("AbortError", "play interrupted");
    };
    run.channel.status(cameraRead({ inUse: true }), true);
    await settle();
    expect(run.ends).toEqual([]);

    // Non-AbortError play() rejection fails the session.
    run.channel.status(cameraRead({ inUse: false }), true);
    await settle();
    video.playImpl = async () => {
      throw { name: "NotReadableError", message: "device lost" };
    };
    run.channel.status(cameraRead({ inUse: true }), true);
    await settle();
    expect(run.ends).toEqual([{ reason: "failed", error: BROWSER_CAMERA_BUSY }]);
  });

  test("forwards unavailable and unrecognized error codes while streaming", async () => {
    const run = await streaming();
    run.channel.error("unavailable", "camera temporarily unavailable");
    run.channel.error("future-code", "new backend warning");
    expect(run.errors).toEqual(["camera temporarily unavailable", "new backend warning"]);
    expect(run.ends).toEqual([]);
    run.session.stop();
  });

  test("skips oversize frames without ending the session", async () => {
    const run = await streaming();
    run.channel.sendResult = "oversize";
    await run.browser.clock.advance(FRAME_MS);
    expect(run.ends).toEqual([]);
    run.channel.sendResult = null;
    await run.browser.clock.advance(FRAME_MS);
    expect(run.channel.frames.length).toBe(2);
    run.session.stop();
  });

  test("releases the canvas backing store in finish()", async () => {
    const run = await streaming();
    const canvas = run.browser.canvases[0]!;
    expect(canvas.width).toBe(1280);
    expect(canvas.height).toBe(960);
    run.session.stop();
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
  });

  test("cancelIfPending cancels locally before wire start and keeps session alive once start is on the wire", async () => {
    // Before startSent (getUserMedia still pending): cancels locally with no stop.
    const pendingBrowser = createFakeBrowser();
    let resolveMedia!: (stream: typeof pendingBrowser.stream) => void;
    pendingBrowser.getUserMedia = () =>
      new Promise((resolve) => {
        resolveMedia = resolve;
      });
    const beforeStart = begin(pendingBrowser);
    await settle();
    expect(beforeStart.session.cancelIfPending()).toBe(true);
    expect(beforeStart.session.cancelIfPending()).toBe(true);
    expect(beforeStart.ends).toEqual([{ reason: "stopped", error: null }]);
    expect(beforeStart.channel.sent).toEqual([]);
    resolveMedia(pendingBrowser.stream);
    await settle();
    expect(pendingBrowser.track.stops).toBe(1);

    // Pre-attach (startSent is true, start is queued in channel): cancels locally with no stop.
    const preAttachChannel = new FakeChannel();
    preAttachChannel.attached = false;
    const preAttach = begin(createFakeBrowser(), preAttachChannel);
    await settle();
    expect(preAttachChannel.pendingStart).toBe(true);
    expect(preAttachChannel.sent).toEqual([]);
    expect(preAttach.session.cancelIfPending()).toBe(true);
    expect(preAttach.ends).toEqual([{ reason: "stopped", error: null }]);
    expect(preAttachChannel.pendingStart).toBe(false);
    expect(preAttachChannel.sent).toEqual([]);
    expect(preAttach.browser.track.stops).toBe(1);

    // Once start is on the wire (still requesting): returns false and keeps session alive.
    const onWire = begin();
    await settle();
    expect(onWire.channel.sent).toEqual(["start"]);
    expect(onWire.session.cancelIfPending()).toBe(false);
    expect(onWire.ends).toEqual([]);
    expect(onWire.channel.sent).toEqual(["start"]);
    expect(onWire.browser.track.stops).toBe(0);
    onWire.channel.status(cameraRead({ inUse: true }), true);
    await settle();
    expect(onWire.states).toEqual(["requesting", "streaming"]);
    expect(onWire.session.cancelIfPending()).toBe(false);
    expect(onWire.ends).toEqual([]);
    onWire.session.stop();
  });

  test("resume retries an active-generation AbortError from video.play() without a new status", async () => {
    const run = await streaming();
    const video = run.browser.videos[0]!;
    const canvas = run.browser.canvases[0]!;

    // An async AbortError rejection retries play() after a short wait.
    run.channel.status(cameraRead({ inUse: false }), true);
    await settle();
    const encodesAfterPause = canvas.encodes.length;
    let asyncAborts = 1;
    video.playImpl = async () => {
      if (asyncAborts-- > 0) throw namedError("AbortError", "play interrupted");
    };
    run.channel.status(cameraRead({ inUse: true }), true);
    await settle();
    expect(run.ends).toEqual([]);
    expect(run.states.at(-1)).toBe("streaming");
    expect(canvas.encodes.length).toBe(encodesAfterPause);
    await run.browser.clock.advance(50);
    expect(run.ends).toEqual([]);
    expect(canvas.encodes.length).toBe(encodesAfterPause + 1);

    // A synchronous AbortError throw retries the same way.
    run.channel.status(cameraRead({ inUse: false }), true);
    await settle();
    const encodesBeforeSyncAbort = canvas.encodes.length;
    let syncAborts = 1;
    video.playImpl = () => {
      if (syncAborts-- > 0) throw namedError("AbortError", "sync abort");
      return Promise.resolve();
    };
    run.channel.status(cameraRead({ inUse: true }), true);
    await settle();
    expect(run.ends).toEqual([]);
    expect(canvas.encodes.length).toBe(encodesBeforeSyncAbort);
    await run.browser.clock.advance(50);
    expect(run.ends).toEqual([]);
    expect(canvas.encodes.length).toBe(encodesBeforeSyncAbort + 1);
    run.session.stop();
  });

  test("start -> stop -> start while start is in flight keeps session 2 alive until ownership", async () => {
    const { socket, channel, sent } = scriptedChannel();
    socket.open();
    socket.status(false, { source: "placeholder" });

    // Session 1 sends start on the wire, then stops before ownership arrives.
    const first = startOn(channel);
    await settle();
    expect(sent).toEqual(['{"type":"start"}']);

    first.session.stop();
    expect(first.ends).toEqual([{ reason: "stopped", error: null }]);
    expect(sent).toEqual(['{"type":"start"}', '{"type":"stop"}']);
    expect(channel.awaitingStopRelease).toBe(true);

    // Session 2 starts immediately; its start is held while stop release is in flight.
    const second = startOn(channel);
    await settle();
    expect(channel.pendingStart).toBe(true);
    expect(sent).toEqual(['{"type":"start"}', '{"type":"stop"}']);

    // Pre-start 1 Hz poll and msg #1's owner: true must neither release early nor start session 2.
    socket.status(false, { source: "placeholder" });
    socket.status(true, { source: "browser", inUse: true });
    await settle();
    expect(second.states).toEqual(["requesting"]);
    expect(second.ends).toEqual([]);
    expect(sent).toEqual(['{"type":"start"}', '{"type":"stop"}']);

    // Msg #2's camera-stopped releases and dispatches msg #3's start while keeping session 2 alive.
    socket.message({ type: "camera-stopped", reason: "stopped" });
    expect(second.ends).toEqual([]);
    expect(sent).toEqual(['{"type":"start"}', '{"type":"stop"}', '{"type":"start"}']);

    // Msg #3's owner: true grants ownership cleanly and starts streaming frames.
    socket.status(true, { source: "browser", inUse: true });
    await settle();
    expect(second.states).toEqual(["requesting", "streaming"]);
    expect(second.ends).toEqual([]);
    expect(sent.at(-1)).toEqual(FAKE_JPEG);

    second.session.stop();
  });

  test("session 2 survives a transient refusal of session 1's stopped in-flight start", async () => {
    const { socket, channel, sent } = scriptedChannel();
    socket.open();
    socket.status(false, { source: "placeholder" });

    // Session 1 puts start on the wire, then stops before ownership arrives.
    const first = startOn(channel);
    await settle();
    expect(sent).toEqual(['{"type":"start"}']);

    first.session.stop();
    expect(first.ends).toEqual([{ reason: "stopped", error: null }]);
    expect(sent).toEqual(['{"type":"start"}', '{"type":"stop"}']);
    expect(channel.awaitingStopRelease).toBe(true);

    // Session 2 starts while stop release is in flight; its start is held.
    const second = startOn(channel);
    await settle();
    expect(channel.pendingStart).toBe(true);
    expect(sent).toEqual(['{"type":"start"}', '{"type":"stop"}']);

    // Session 1's stale transient refusal releases the stop and dispatches Session 2's start
    // without forwarding the error or killing Session 2.
    socket.message({ type: "error", code: "unavailable", error: "busy" });
    await settle();
    expect(channel.awaitingStopRelease).toBe(false);
    expect(channel.pendingStart).toBe(false);
    expect(sent).toEqual(['{"type":"start"}', '{"type":"stop"}', '{"type":"start"}']);
    expect(second.states).toEqual(["requesting"]);
    expect(second.errors).toEqual([]);
    expect(second.ends).toEqual([]);

    // Session 2's own start succeeds and streams frames cleanly.
    socket.status(true, { source: "browser", inUse: true });
    await settle();
    expect(second.states).toEqual(["requesting", "streaming"]);
    expect(second.errors).toEqual([]);
    expect(second.ends).toEqual([]);
    expect(sent.at(-1)).toEqual(FAKE_JPEG);

    second.session.stop();
  });
});

describe("review round 4", () => {
  test("a failed start detach reload refuses start at once, sends no stop, and the next start streams", async () => {
    const { socket, channel, sent, texts } = scriptedChannel();
    socket.open();
    socket.status(false, { source: "image" });

    const first = startOn(channel);
    await settle();
    expect(texts()).toEqual(['{"type":"start"}']);

    // LLP 0008 reload queue: the requester gets `reload-failed`, the emulator keeps its image,
    // and no socket owns the feed.
    socket.message({ type: "error", code: "reload-failed", error: "reloadEnvironment failed" });
    socket.status(false, { source: "image" });
    expect(first.ends).toEqual([
      { reason: "failed", error: "The emulator refused the camera change." },
    ]);
    expect(first.browser.track.stops).toBe(1);
    // No owner timer is left, so the session does not wait 10 s for an answer.
    expect(first.browser.clock.pending()).toBe(0);
    await first.browser.clock.advance(10_000);
    expect(first.ends).toHaveLength(1);
    expect(texts()).toEqual(['{"type":"start"}']);
    expect(channel.awaitingStopRelease).toBe(false);
    expect(channel.pendingStart).toBe(false);

    const second = startOn(channel);
    await settle();
    expect(texts()).toEqual(['{"type":"start"}', '{"type":"start"}']);
    socket.status(true, { source: "browser", inUse: true });
    await settle();
    expect(second.states).toEqual(["requesting", "streaming"]);
    expect(second.ends).toEqual([]);
    expect(sent.at(-1)).toEqual(FAKE_JPEG);
    second.session.stop();
  });

  for (const code of ["unavailable", "reload-failed"]) {
    test(`a transient ${code} while a start waits for an owned stop's release does not end the next session`, async () => {
      const { socket, channel, sent, texts } = scriptedChannel();
      socket.open();
      socket.status(false, { source: "placeholder" });

      const first = startOn(channel);
      await settle();
      socket.status(true, { source: "browser", inUse: true });
      await settle();
      expect(first.states).toEqual(["requesting", "streaming"]);
      first.session.stop();
      expect(texts()).toEqual(['{"type":"start"}', '{"type":"stop"}']);
      expect(channel.awaitingStopRelease).toBe(true);

      // Session 2's start is held until the backend releases session 1's stop.
      const second = startOn(channel);
      await settle();
      expect(channel.pendingStart).toBe(true);

      // A refusal never releases a stop from the owner, so the channel forwards it.
      socket.message({ type: "error", code, error: "transient" });
      await settle();
      expect(second.ends).toEqual([]);
      expect(second.errors).toEqual([]);
      expect(second.states).toEqual(["requesting"]);
      expect(channel.pendingStart).toBe(true);
      expect(channel.awaitingStopRelease).toBe(true);

      socket.message({ type: "camera-stopped", reason: "stopped" });
      expect(texts()).toEqual(['{"type":"start"}', '{"type":"stop"}', '{"type":"start"}']);
      socket.status(true, { source: "browser", inUse: true });
      await settle();
      expect(second.states).toEqual(["requesting", "streaming"]);
      expect(second.ends).toEqual([]);
      expect(sent.at(-1)).toEqual(FAKE_JPEG);
      second.session.stop();
    });
  }

  test("an unknown physical rotation draws the portrait region by default", async () => {
    const run = await streaming({ rotation: null });
    const context = run.browser.canvases[0]!.context;
    expect(context.draws[0]).toEqual({ source: [280, 0, 720, 960], target: [0, 0, 720, 960] });
    // One fill at setup, one at the switch to portrait.
    expect(context.fills).toHaveLength(2);
    run.session.stop();
  });

  test("an unknown physical rotation follows a landscape hint", async () => {
    const run = await streaming({ rotation: null, fallbackPortrait: () => false });
    const context = run.browser.canvases[0]!.context;
    expect(context.draws[0]).toEqual({ source: [0, 0, 1280, 960], target: [0, 0, 1280, 960] });
    expect(context.fills).toHaveLength(1);
    run.session.stop();
  });

  test("each frame re-reads the hint while the rotation stays unknown, and a known rotation wins", async () => {
    let portraitHint = true;
    const run = await streaming({ rotation: null, fallbackPortrait: () => portraitHint });
    const context = run.browser.canvases[0]!.context;
    expect(context.draws.at(-1)?.target).toEqual([0, 0, 720, 960]);

    portraitHint = false;
    await run.browser.clock.advance(FRAME_MS);
    expect(context.draws.at(-1)?.target).toEqual([0, 0, 1280, 960]);
    expect(context.fills).toHaveLength(2);

    portraitHint = true;
    await run.browser.clock.advance(FRAME_MS);
    expect(context.draws.at(-1)?.target).toEqual([0, 0, 720, 960]);
    expect(context.fills).toHaveLength(3);

    run.channel.status(cameraRead({ physicalRotation: 1 }), true);
    await run.browser.clock.advance(FRAME_MS);
    expect(context.draws.at(-1)?.target).toEqual([0, 0, 1280, 960]);
    await run.browser.clock.advance(FRAME_MS);
    expect(context.draws.at(-1)?.target).toEqual([0, 0, 1280, 960]);
    run.session.stop();
  });

  test("inUse true -> false pauses, and inUse null resumes encoding", async () => {
    const run = await streaming();
    const canvas = run.browser.canvases[0]!;
    run.channel.status(cameraRead({ inUse: false, activeCameras: [] }), true);
    await settle();
    const sent = run.channel.frames.length;
    const encodes = canvas.encodes.length;
    await run.browser.clock.advance(3000);
    expect(run.channel.frames.length).toBe(sent);
    expect(canvas.encodes.length).toBe(encodes);
    expect(run.browser.clock.pending()).toBe(0);

    run.channel.status(cameraRead({ inUse: null, activeCameras: [] }), true);
    await settle();
    expect(run.channel.frames.length).toBe(sent + 1);
    await run.browser.clock.advance(FRAME_MS);
    expect(run.channel.frames.length).toBe(sent + 2);
    expect(run.states).toEqual(["requesting", "streaming", "waiting", "streaming"]);
    run.session.stop();
  });

  test("stop() inside onState(requesting) leaves no listener and never asks for the camera", async () => {
    const browser = createFakeBrowser();
    const channel = new FakeChannel();
    let subscribes = 0;
    const subscribe = channel.subscribe.bind(channel);
    channel.subscribe = (listener) => {
      subscribes++;
      return subscribe(listener);
    };
    const ends: BrowserCameraEnd[] = [];
    const session = startBrowserCameraSession({
      channel,
      environment: browser.environment,
      onState: (state) => {
        if (state === "requesting") session.stop();
      },
      onEnd: (end) => ends.push(end),
    });
    await settle();
    expect(ends).toEqual([{ reason: "stopped", error: null }]);
    expect(browser.pagehide.listenerCount("pagehide")).toBe(0);
    expect(subscribes).toBe(0);
    expect(channel.listeners.size).toBe(0);
    expect(browser.constraints).toEqual([]);
    expect(channel.sent).toEqual([]);
  });

  test("a framed page that cannot capture says why and never asks the embedding page", async () => {
    for (const [options, expected] of [
      [{ framed: true, secure: false, withMedia: false }, BROWSER_CAMERA_INSECURE],
      [{ framed: true, secure: false }, BROWSER_CAMERA_INSECURE],
      [{ framed: true, withMedia: false }, BROWSER_CAMERA_UNSUPPORTED],
    ] as const) {
      const browser = createFakeBrowser(options);
      browser.policy = { allowsFeature: (feature) => feature !== "camera" };
      const run = begin(browser);
      await settle();
      expect(run.ends).toEqual([{ reason: "failed", error: expected }]);
      expect(browser.parent?.messages).toEqual([]);
      expect(browser.storage.size).toBe(0);
      expect(browser.constraints).toEqual([]);
      expect(run.channel.sent).toEqual([]);
    }
  });

  test("an AbortError on every play() retry fails the session instead of stalling", async () => {
    const run = await streaming();
    const video = run.browser.videos[0]!;
    run.channel.status(cameraRead({ inUse: false }), true);
    await settle();
    const playsBefore = video.plays;
    video.playImpl = async () => {
      throw namedError("AbortError", "play interrupted");
    };
    run.channel.status(cameraRead({ inUse: true }), true);
    await settle();
    expect(video.plays).toBe(playsBefore + 1);
    await run.browser.clock.advance(50);
    expect(run.ends).toEqual([]);
    expect(video.plays).toBe(playsBefore + 2);
    await run.browser.clock.advance(50);
    expect(video.plays).toBe(playsBefore + 3);
    expect(run.ends).toEqual([{ reason: "failed", error: BROWSER_CAMERA_RETRY }]);
    expect(run.channel.sent).toEqual(["start", "stop"]);
    expect(run.browser.track.stops).toBe(1);
    expect(run.browser.clock.pending()).toBe(0);
  });

  test("a pause during a play() retry cancels it and resets the retry count", async () => {
    const run = await streaming();
    const video = run.browser.videos[0]!;
    const canvas = run.browser.canvases[0]!;
    run.channel.status(cameraRead({ inUse: false }), true);
    await settle();
    video.playImpl = async () => {
      throw namedError("AbortError", "play interrupted");
    };
    run.channel.status(cameraRead({ inUse: true }), true);
    await settle();
    expect(run.browser.clock.pending()).toBe(1);
    run.channel.status(cameraRead({ inUse: false }), true);
    await settle();
    expect(run.browser.clock.pending()).toBe(0);
    const playsAfterPause = video.plays;
    await run.browser.clock.advance(200);
    expect(video.plays).toBe(playsAfterPause);
    expect(run.ends).toEqual([]);

    // Two aborts and then a play that works: within the retry budget only after the reset.
    let aborts = 2;
    video.playImpl = async () => {
      if (aborts-- > 0) throw namedError("AbortError", "play interrupted");
    };
    const encodes = canvas.encodes.length;
    run.channel.status(cameraRead({ inUse: true }), true);
    await settle();
    await run.browser.clock.advance(50);
    await run.browser.clock.advance(50);
    expect(run.ends).toEqual([]);
    expect(canvas.encodes.length).toBe(encodes + 1);
    run.session.stop();
  });

  test("a stop during a play() retry cancels it", async () => {
    const run = await streaming();
    const video = run.browser.videos[0]!;
    run.channel.status(cameraRead({ inUse: false }), true);
    await settle();
    video.playImpl = async () => {
      throw namedError("AbortError", "play interrupted");
    };
    run.channel.status(cameraRead({ inUse: true }), true);
    await settle();
    expect(run.browser.clock.pending()).toBe(1);
    run.session.stop();
    expect(run.browser.clock.pending()).toBe(0);
    const plays = video.plays;
    await run.browser.clock.advance(200);
    expect(video.plays).toBe(plays);
    expect(run.ends).toEqual([{ reason: "stopped", error: null }]);
  });
});

import { beforeEach, expect, mock, test } from "bun:test";

let sendResult = "sent";
let sent = 0;
let frameStops = 0;
let disconnected: (() => void) | undefined;
let cameraStopped: (() => void) | undefined;
mock.module("../../socket/client-control", () => ({
  sendCameraFrame() {
    sent++;
    return sendResult;
  },
  stopCameraFrames() {
    frameStops++;
  },
  onCameraStopped(_udid: string, listener: () => void) {
    cameraStopped = listener;
    return () => {
      cameraStopped = undefined;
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
  BROWSER_CAMERA_FRAME_BLOCKED,
  BROWSER_CAMERA_REFUSED_IN_FRAME,
  heldBrowserCamera,
  holdBrowserCamera,
  onBrowserCameraFailure,
  releaseBrowserCamera,
  reportBrowserCameraFailure,
  startBrowserCamera,
  stopBrowserCameraExcept,
  takeBrowserCameraFailure,
} = await import("../../client/utils/browser-camera");

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

class Track extends EventTarget {
  label = "Test camera";
  stops = 0;
  stop() {
    this.stops++;
  }
}
let track: Track;
let errors: string[];
let media: () => Promise<unknown>;
let play: () => Promise<void>;
let constraints: MediaStreamConstraints | undefined;
let videoSize: { width: number; height: number };
let drawn: { width: number; height: number }[];
let controller: AbortController;
let encoded: (() => void) | undefined;
let holdEncoding = false;
let encodeFails = false;
const globals = globalThis as Record<string, unknown>;
let pageHideListeners: Set<() => void>;

beforeEach(() => {
  track = new Track();
  errors = [];
  sent = 0;
  frameStops = 0;
  encodeFails = false;
  sendResult = "sent";
  disconnected = undefined;
  cameraStopped = undefined;
  encoded = undefined;
  holdEncoding = false;
  controller = new AbortController();
  media = async () => ({ getTracks: () => [track], getVideoTracks: () => [track] });
  play = async () => {};
  constraints = undefined;
  videoSize = { width: 1920, height: 1080 };
  drawn = [];
  globals.navigator = {
    mediaDevices: {
      getUserMedia: (asked: MediaStreamConstraints) => {
        constraints = asked;
        return media();
      },
    },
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
  globals.document = {
    createElement(tag: string) {
      if (tag === "video")
        return {
          readyState: 2,
          videoWidth: videoSize.width,
          videoHeight: videoSize.height,
          play: () => play(),
        };
      const canvas = {
        width: 0,
        height: 0,
        getContext: () => ({
          drawImage() {
            drawn.push({ width: canvas.width, height: canvas.height });
          },
        }),
        toBlob(callback: (blob: Blob | null) => void) {
          const complete = () =>
            callback(encodeFails ? null : new Blob([new Uint8Array([1, 2, 3])]));
          if (holdEncoding) encoded = complete;
          else complete();
        },
      };
      return canvas;
    },
  };
});
const begin = () =>
  startBrowserCamera({
    udid: "DEVICE-A",
    signal: controller.signal,
    onError: (message) => errors.push(message),
  });
const flush = () => new Promise((resolve) => setTimeout(resolve, 5));

test("releases tracks when permission resolves after cancellation", async () => {
  const pending = deferred<unknown>();
  media = () => pending.promise;
  const opening = begin();
  controller.abort();
  pending.resolve({ getTracks: () => [track], getVideoTracks: () => [track] });
  await expect(opening).rejects.toThrow();
  expect(track.stops).toBe(1);
  expect(sent).toBe(0);
});

test("abort while video playback is pending stops tracks immediately", async () => {
  const pending = deferred<void>();
  play = () => pending.promise;
  const opening = begin();
  await flush();
  controller.abort();
  expect(track.stops).toBe(1);
  pending.resolve();
  await expect(opening).rejects.toThrow();
  expect(track.stops).toBe(1);
});

test("sends nothing until started and stops tracks exactly once", async () => {
  const session = await begin();
  await flush();
  expect(sent).toBe(0);
  session.start();
  await flush();
  expect(sent).toBe(1);
  session.stop();
  session.stop();
  controller.abort();
  expect(track.stops).toBe(1);
});

test("asks for a 4:3 stream and sends frames up to 1280x960", async () => {
  // A portrait frame crops a landscape source, so a taller source keeps more detail.
  for (const [width, height, expected] of [
    [1920, 1080, { width: 1280, height: 720 }],
    [1600, 1200, { width: 1280, height: 960 }],
    [640, 480, { width: 640, height: 480 }],
  ] as const) {
    videoSize = { width, height };
    drawn = [];
    const session = await begin();
    const video = constraints?.video as MediaTrackConstraints;
    expect(video.aspectRatio).toEqual({ ideal: 4 / 3 });
    expect(video.width).toEqual({ ideal: 1280 });
    expect(video.height).toEqual({ ideal: 960 });
    session.start();
    await flush();
    expect(drawn[0]).toEqual(expected);
    session.stop();
  }
});

test("stopping during encoding discards the late frame", async () => {
  holdEncoding = true;
  const session = await begin();
  session.start();
  session.stop();
  encoded?.();
  await flush();
  expect(sent).toBe(0);
  expect(track.stops).toBe(1);
});

test("backpressure drops remain nonfatal", async () => {
  sendResult = "dropped";
  const session = await begin();
  session.start();
  await flush();
  expect(track.stops).toBe(0);
  expect(errors).toEqual([]);
  session.stop();
});

test("transport loss releases the camera immediately", async () => {
  const session = await begin();
  session.start();
  disconnected?.();
  expect(track.stops).toBe(1);
  expect(errors[0]).toContain("connection closed");
  session.stop();
  expect(track.stops).toBe(1);
});

test("an ended track stops the session and reports a reconnect action", async () => {
  const session = await begin();
  session.start();
  track.dispatchEvent(new Event("ended"));
  expect(track.stops).toBe(1);
  expect(errors[0]).toContain("reconnect");
  session.stop();
});

test("ownership loss releases tracks and explains how to reconnect", async () => {
  const session = await begin();
  session.start();
  cameraStopped?.();
  expect(track.stops).toBe(1);
  expect(errors[0]).toContain("another session");
  expect(cameraStopped).toBeUndefined();
  session.stop();
  expect(track.stops).toBe(1);
});

test("a frame the preview connection refuses stops the session and says how to recover", async () => {
  sendResult = "disconnected";
  const session = await begin();
  session.start();
  await flush();
  expect(sent).toBe(1);
  expect(track.stops).toBe(1);
  expect(errors).toEqual([
    "The preview connection closed. Reconnect, then pick Browser camera again.",
  ]);
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(sent).toBe(1);
  session.stop();
  expect(track.stops).toBe(1);
});

test("a frame the browser cannot encode stops the session and asks for a retry", async () => {
  encodeFails = true;
  const session = await begin();
  session.start();
  await flush();
  expect(sent).toBe(0);
  expect(track.stops).toBe(1);
  expect(errors).toEqual(["Could not encode a camera frame. Pick Browser camera to retry."]);
  session.stop();
  expect(track.stops).toBe(1);
});

test("pause stops sending frames but keeps the tracks and the helper's stream", async () => {
  holdEncoding = true;
  const session = await begin();
  session.start();
  await flush();
  // Pause while a frame is encoding: that frame may still go out, but no later one.
  session.pause();
  holdEncoding = false;
  encoded?.();
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(sent).toBe(1);
  expect(track.stops).toBe(0);
  expect(frameStops).toBe(0);
  expect(errors).toEqual([]);
  session.stop();
  expect(track.stops).toBe(1);
  expect(frameStops).toBe(1);
});

test("pause between frames sends no further frames", async () => {
  const session = await begin();
  session.start();
  await flush();
  expect(sent).toBe(1);
  session.pause();
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(sent).toBe(1);
  expect(track.stops).toBe(0);
  expect(frameStops).toBe(0);
  session.stop();
});

test("resume after a pause sends frames again", async () => {
  const session = await begin();
  session.start();
  await flush();
  session.pause();
  const paused = sent;
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(sent).toBe(paused);
  session.resume();
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(sent).toBeGreaterThan(paused);
  expect(frameStops).toBe(0);
  session.stop();
});

test("resume while the paused frame still encodes starts no second loop", async () => {
  holdEncoding = true;
  const session = await begin();
  session.start();
  await flush();
  session.pause();
  holdEncoding = false;
  session.resume();
  await flush();
  // The encoding frame schedules the next one itself.
  expect(sent).toBe(0);
  encoded?.();
  await flush();
  expect(sent).toBe(1);
  session.stop();
});

function fakeSession(counter: { stops: number }) {
  return {
    label: "Held camera",
    start() {},
    pause() {},
    resume() {},
    stop() {
      counter.stops++;
    },
  };
}
const hold = (udid: string, counter: { stops: number }) => {
  const session = fakeSession(counter);
  holdBrowserCamera({ udid, session, abort: new AbortController() });
  return session;
};

test("holding a replacement stops the feed it supersedes", () => {
  const first = { stops: 0 };
  hold("DEVICE-A", first);
  const second = { stops: 0 };
  hold("DEVICE-A", second);
  expect(first.stops).toBe(1);
  expect(second.stops).toBe(0);
  expect(heldBrowserCamera("DEVICE-A")?.session.label).toBe("Held camera");
  releaseBrowserCamera("DEVICE-A");
  expect(second.stops).toBe(0);
});

test("a feed for a device the page left is stopped, the shown one is kept", () => {
  const counter = { stops: 0 };
  hold("DEVICE-A", counter);
  stopBrowserCameraExcept("DEVICE-A");
  expect(counter.stops).toBe(0);
  expect(heldBrowserCamera("DEVICE-A")).not.toBeNull();
  stopBrowserCameraExcept("DEVICE-B");
  expect(counter.stops).toBe(1);
  expect(heldBrowserCamera("DEVICE-A")).toBeNull();
});

test("a failure drops the held feed so no later mount adopts a stopped session", () => {
  const counter = { stops: 0 };
  const abort = new AbortController();
  holdBrowserCamera({ udid: "DEVICE-A", session: fakeSession(counter), abort });
  const seen: string[] = [];
  const off = onBrowserCameraFailure((udid, failed, message) => {
    if (failed === abort) seen.push(`${udid}:${message}`);
  });
  reportBrowserCameraFailure("DEVICE-A", abort, "The camera stopped.");
  off();
  expect(seen).toEqual(["DEVICE-A:The camera stopped."]);
  expect(heldBrowserCamera("DEVICE-A")).toBeNull();
});

test("a failed held feed keeps its reason for the next panel once", () => {
  const abort = new AbortController();
  holdBrowserCamera({ udid: "DEVICE-A", session: fakeSession({ stops: 0 }), abort });
  reportBrowserCameraFailure("DEVICE-A", abort, "The camera stopped.");
  expect(takeBrowserCameraFailure("DEVICE-B")).toBeNull();
  expect(takeBrowserCameraFailure("DEVICE-A")).toBe("The camera stopped.");
  expect(takeBrowserCameraFailure("DEVICE-A")).toBeNull();
});

test("a failure shown by an open panel is not kept", () => {
  const abort = new AbortController();
  holdBrowserCamera({ udid: "DEVICE-A", session: fakeSession({ stops: 0 }), abort });
  const off = onBrowserCameraFailure(() => {});
  reportBrowserCameraFailure("DEVICE-A", abort, "The camera stopped.");
  off();
  expect(takeBrowserCameraFailure("DEVICE-A")).toBeNull();
});

test("page hide stops a feed that outlived its tool", () => {
  const counter = { stops: 0 };
  hold("DEVICE-A", counter);
  for (const listener of pageHideListeners) listener();
  expect(counter.stops).toBe(1);
  expect(heldBrowserCamera("DEVICE-A")).toBeNull();
  expect(pageHideListeners.size).toBe(0);
});

test("a frame that blocks the camera asks the embedding page and does not open the camera", async () => {
  const posted: unknown[] = [];
  let opened = 0;
  media = async () => {
    opened++;
    return { getTracks: () => [track], getVideoTracks: () => [track] };
  };
  Object.assign(globals.window as object, {
    parent: { postMessage: (message: unknown) => posted.push(message) },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  });
  Object.assign(globals.document as object, { permissionsPolicy: { allowsFeature: () => false } });
  await expect(
    startBrowserCamera({
      udid: "A",
      signal: controller.signal,
      onError: (message) => errors.push(message),
    }),
  ).rejects.toThrow(BROWSER_CAMERA_FRAME_BLOCKED);
  expect(posted).toEqual([{ type: "serve-sim:permission-request", permission: "camera" }]);
  expect(opened).toBe(0);
});

test("a frame that allows the camera opens it without asking the embedding page", async () => {
  const posted: unknown[] = [];
  let opened = 0;
  media = async () => {
    opened++;
    return { getTracks: () => [track], getVideoTracks: () => [track] };
  };
  Object.assign(globals.window as object, {
    parent: { postMessage: (message: unknown) => posted.push(message) },
  });
  Object.assign(globals.document as object, {
    permissionsPolicy: { allowsFeature: (feature: string) => feature === "camera" },
  });
  const session = await startBrowserCamera({
    udid: "A",
    signal: controller.signal,
    onError: (message) => errors.push(message),
  });
  session.stop();
  expect(posted).toEqual([]);
  expect(opened).toBe(1);
});

function refusal(name: string) {
  const error = new Error("Permission denied");
  error.name = name;
  return error;
}

test("a refusal in a frame with no policy API asks the embedding page and names both causes", async () => {
  const posted: unknown[] = [];
  media = async () => {
    throw refusal("NotAllowedError");
  };
  Object.assign(globals.window as object, {
    parent: { postMessage: (message: unknown) => posted.push(message) },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  });
  await expect(begin()).rejects.toThrow(BROWSER_CAMERA_REFUSED_IN_FRAME);
  expect(posted).toEqual([{ type: "serve-sim:permission-request", permission: "camera" }]);
});

test("a refusal in a frame whose policy allows the camera does not ask the embedding page", async () => {
  const posted: unknown[] = [];
  media = async () => {
    throw refusal("NotAllowedError");
  };
  Object.assign(globals.window as object, {
    parent: { postMessage: (message: unknown) => posted.push(message) },
  });
  Object.assign(globals.document as object, {
    permissionsPolicy: { allowsFeature: (feature: string) => feature === "camera" },
  });
  await expect(begin()).rejects.toThrow("Permission denied");
  expect(posted).toEqual([]);
});

test("another capture error in a frame with no policy API does not ask the embedding page", async () => {
  const posted: unknown[] = [];
  media = async () => {
    throw refusal("NotFoundError");
  };
  Object.assign(globals.window as object, {
    parent: { postMessage: (message: unknown) => posted.push(message) },
  });
  await expect(begin()).rejects.toThrow("Permission denied");
  expect(posted).toEqual([]);
});

test("a refusal on a page that is not framed keeps the browser's error", async () => {
  media = async () => {
    throw refusal("SecurityError");
  };
  const win = globals.window as { parent?: unknown };
  win.parent = win;
  await expect(begin()).rejects.toThrow("Permission denied");
});

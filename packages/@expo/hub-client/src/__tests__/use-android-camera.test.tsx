import { afterEach, beforeEach, expect, test } from "bun:test";
import { useRef } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import { type CameraSocket } from "../android-camera-socket";
import { useAndroidCamera } from "../useAndroidCamera";
import {
  cameraStatus,
  createFakeBrowser,
  FakeStream,
  type FakeBrowser,
  settle,
} from "./browser-camera-fakes";
import { createGlobalStubs } from "./test-globals";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const BASE = "http://hub.example.test/base/vendor/serve-emu";
const { stubGlobal, restoreGlobals } = createGlobalStubs();

class FakeSocket implements CameraSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  bufferedAmount = 0;
  binaryType = "blob";
  readonly sent: (string | Uint8Array)[] = [];
  readonly listeners = new Map<string, ((event: any) => void)[]>();

  constructor(
    readonly url: string,
    readonly protocols?: string[],
  ) {
    FakeSocket.all.push(this);
  }

  addEventListener(type: string, listener: (event: any) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  send(data: string | Uint8Array) {
    this.sent.push(data);
  }

  close(code = 1000) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", { code });
  }

  emit(type: string, event: object = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  texts() {
    return this.sent.filter((data): data is string => typeof data === "string");
  }

  frames() {
    return this.sent.filter((data) => typeof data !== "string");
  }

  status(owner: boolean, overrides = {}) {
    this.emit("message", {
      data: JSON.stringify({
        type: "camera-status",
        camera: { supported: true, ...cameraStatus(overrides) },
        owner,
      }),
    });
  }

  message(value: object) {
    this.emit("message", { data: JSON.stringify(value) });
  }

  attach(overrides = {}) {
    this.readyState = 1;
    this.emit("open");
    this.status(false, { source: "placeholder", ...overrides });
  }
}

interface FetchCall {
  url: string;
  method: string;
  body: unknown;
  headers: Headers;
}

let renderer: ReactTestRenderer | null = null;
let camera: ReturnType<typeof useAndroidCamera>;
let fetches: FetchCall[];
let cameraBody: Record<string, unknown>;
let putResponse: () => Response | Promise<Response>;
let polls: (() => void)[];
let browser: FakeBrowser;

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  FakeSocket.all = [];
  fetches = [];
  polls = [];
  browser = createFakeBrowser();
  cameraBody = { supported: true, ...cameraStatus({ source: "placeholder", inUse: false }) };
  putResponse = () => json({ ok: true, camera: { ...cameraBody, source: "image" } });
  stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    fetches.push({
      url: String(input),
      method,
      body: init.body,
      headers: new Headers(init.headers),
    });
    if (method === "PUT") return putResponse();
    return json({ ok: true, camera: cameraBody });
  });
  // The poll runs only when a test calls it.
  stubGlobal("setInterval", (callback: () => void) => {
    polls.push(callback);
    return polls.length;
  });
  stubGlobal("clearInterval", () => {});
});

afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = null;
  restoreGlobals();
});

function Harness({
  device = "emulator-5554",
  token = "secret",
}: {
  device?: string;
  token?: string;
}) {
  const scopeRef = useRef(device);
  scopeRef.current = device;
  camera = useAndroidCamera({
    active: true,
    baseUrl: BASE,
    device,
    scope: device,
    scopeRef,
    token,
    WebSocket: FakeSocket,
    browserEnvironment: browser.environment,
  });
  return null;
}

async function mount(props: { device?: string; token?: string } = {}) {
  await act(async () => {
    renderer = create(<Harness {...props} />);
  });
  await act(settle);
}

async function step(run: () => void | Promise<void>) {
  await act(async () => {
    await run();
    await settle();
  });
}

const reads = () => fetches.filter((call) => call.method === "GET").length;

test("an older serve-emu gets fallback fields, no socket, and a clear error on start", async () => {
  cameraBody = {
    supported: true,
    wiredAtLaunch: true,
    feeds: [{ facing: "back", present: true, placeholder: false, digest: "d" }],
  };
  await mount();
  expect(camera.camera).toMatchObject({ mode: "imagefile", source: "image", liveSupported: false });
  expect(FakeSocket.all).toHaveLength(0);
  await step(() => camera.startBrowserCamera());
  // The payload has no live fields, so serve-emu, not the emulator, is too old.
  expect(camera.cameraError).toContain("Update serve-emu");
  expect(camera.browserCameraState).toBe("idle");
  expect(browser.constraints).toEqual([]);
});

test("an emulator booted with old flags asks for a restart, not an app relaunch", async () => {
  cameraBody = {
    supported: true,
    ...cameraStatus({ mode: "imagefile", emulatorRestartRequired: true, source: "placeholder" }),
  };
  await mount();
  expect(camera.camera?.emulatorRestartRequired).toBe(true);
  expect(FakeSocket.all).toHaveLength(0);
  await step(() => camera.startBrowserCamera());
  expect(camera.cameraError).toContain("Restart the emulator");
});

test("environment mode opens the socket with the token subprotocol and the device", async () => {
  await mount();
  expect(FakeSocket.all).toHaveLength(1);
  const socket = FakeSocket.all[0]!;
  expect(socket.url).toBe(
    "ws://hub.example.test/base/vendor/serve-emu/ws/camera?device=emulator-5554",
  );
  expect(socket.protocols).toEqual(["serve-emu.token.secret"]);
  // The HTTP read carries the token as a header.
  expect(fetches[0]?.headers.get("authorization")).toBe("Bearer secret");
});

test("camera-status replaces the HTTP poll while the socket is attached", async () => {
  await mount();
  const socket = FakeSocket.all[0]!;
  await step(() => socket.attach({ source: "video", inUse: true, physicalRotation: 0 }));
  expect(camera.camera).toMatchObject({ source: "video", inUse: true, physicalRotation: 0 });
  const before = reads();
  await step(() => polls[0]!());
  expect(reads()).toBe(before);
  await step(() => socket.close(1006));
  await step(() => polls[0]!());
  expect(reads()).toBe(before + 1);
});

test("a closed socket reconnects after a backoff", async () => {
  await mount();
  await step(() => FakeSocket.all[0]!.attach());
  await step(() => FakeSocket.all[0]!.close(1006));
  expect(FakeSocket.all).toHaveLength(1);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1100));
  });
  expect(FakeSocket.all).toHaveLength(2);
});

test("start, stream, pause on inUse false, and stop", async () => {
  await mount();
  const socket = FakeSocket.all[0]!;
  await step(() => socket.attach());
  await step(() => camera.startBrowserCamera());
  expect(camera.browserCameraState).toBe("requesting");
  expect(socket.texts()).toEqual(['{"type":"start"}']);

  await step(() => socket.status(true, { source: "browser", inUse: true }));
  expect(camera.browserCameraState).toBe("streaming");
  expect(socket.frames()).toHaveLength(1);
  await step(() => browser.clock.advance(1000));
  expect(socket.frames()).toHaveLength(16);

  await step(() => socket.status(true, { source: "browser", inUse: false }));
  expect(camera.browserCameraState).toBe("waiting");
  await step(() => browser.clock.advance(1000));
  expect(socket.frames()).toHaveLength(16);

  await step(() => camera.stopBrowserCamera());
  expect(camera.browserCameraState).toBe("idle");
  expect(socket.texts()).toEqual(['{"type":"start"}', '{"type":"stop"}']);
  expect(browser.track.stops).toBe(1);
  expect(camera.cameraError).toBeNull();
});

test("a second start while a feed runs does nothing", async () => {
  await mount();
  await step(() => FakeSocket.all[0]!.attach());
  await step(() => camera.startBrowserCamera());
  await step(() => camera.startBrowserCamera());
  expect(browser.constraints).toHaveLength(1);
});

test("owner loss ends the feed with a message and keeps the socket", async () => {
  await mount();
  const socket = FakeSocket.all[0]!;
  await step(() => socket.attach());
  await step(() => camera.startBrowserCamera());
  await step(() => socket.status(true, { source: "browser", inUse: true }));
  await step(() => {
    socket.message({ type: "camera-stopped", reason: "replaced" });
    socket.status(false, { source: "browser", inUse: true });
  });
  expect(camera.browserCameraState).toBe("idle");
  expect(camera.cameraError).toContain("another source or tab");
  expect(browser.track.stops).toBe(1);
  expect(socket.texts()).toEqual(['{"type":"start"}']);
  expect(socket.readyState).not.toBe(3);
});

test("a refused start shows the backend's reason", async () => {
  await mount();
  const socket = FakeSocket.all[0]!;
  await step(() => socket.attach());
  await step(() => camera.startBrowserCamera());
  await step(() =>
    socket.message({ type: "error", error: "raw", code: "emulator-restart-required" }),
  );
  expect(camera.browserCameraState).toBe("idle");
  expect(camera.cameraError).toContain("Restart the emulator");
});

test("a permission denial ends the feed with its message", async () => {
  browser.getUserMedia = async () => {
    const error = new Error("denied");
    error.name = "NotAllowedError";
    throw error;
  };
  await mount();
  await step(() => FakeSocket.all[0]!.attach());
  await step(() => camera.startBrowserCamera());
  expect(camera.browserCameraState).toBe("idle");
  expect(camera.cameraError).toContain("Camera access was refused");
  expect(FakeSocket.all[0]!.texts()).toEqual([]);
});

test("owner: true with no feed on this page gets a stop", async () => {
  await mount();
  const socket = FakeSocket.all[0]!;
  await step(() => socket.attach());
  await step(() => socket.status(true, { source: "browser" }));
  expect(socket.texts()).toEqual(['{"type":"stop"}']);
});

test("setCameraSource sends a PUT and gives up this page's feed without a Disable", async () => {
  await mount();
  const socket = FakeSocket.all[0]!;
  await step(() => socket.attach());
  await step(() => camera.startBrowserCamera());
  await step(() => socket.status(true, { source: "browser", inUse: true }));
  await step(() => camera.setCameraSource({ kind: "webcam", id: "host-cam-1" }));
  const put = fetches.find((call) => call.method === "PUT")!;
  expect(put.url).toBe(`${BASE}/api/camera/source?device=emulator-5554`);
  expect(put.body).toBe('{"kind":"webcam","id":"host-cam-1"}');
  expect(put.headers.get("authorization")).toBe("Bearer secret");
  expect(socket.texts()).toEqual(['{"type":"start"}']);
  expect(camera.camera?.source).toBe("image");
  // The feed runs until the backend takes it. Its `camera-stopped` is expected, so no error shows.
  expect(camera.browserCameraState).toBe("streaming");
  await step(() => {
    socket.message({ type: "camera-stopped", reason: "replaced" });
    socket.status(false, { source: "webcam", webcamId: "host-cam-1" });
  });
  expect(browser.track.stops).toBe(1);
  expect(camera.browserCameraState).toBe("idle");
  expect(camera.cameraError).toBeNull();
  expect(socket.texts()).toEqual(['{"type":"start"}']);
});

test("an owner status during a source change that replaced this feed sends no stop", async () => {
  let answer!: () => void;
  putResponse = () =>
    new Promise((resolve) => {
      answer = () => resolve(json({ ok: true, camera: { ...cameraBody, source: "video" } }));
    });
  await mount();
  const socket = FakeSocket.all[0]!;
  await step(() => socket.attach());
  await step(() => camera.startBrowserCamera());
  await step(() => socket.status(true, { source: "browser", inUse: true }));
  await step(() => camera.setCameraSource({ kind: "video" }));
  // An inUse change reaches every socket before the backend handles the PUT.
  await step(() => socket.status(true, { source: "browser", inUse: false }));
  expect(socket.texts()).toEqual(['{"type":"start"}']);
  // HTTP and the socket are separate connections, so the PUT answer can come first, before
  // an owner status that was already on its way, and before the feed's `camera-stopped`.
  // Because a socket status already arrived while PUT was in flight, the attached socket stays
  // authoritative until its own `camera-status` arrives below.
  await step(() => answer());
  expect(camera.camera?.source).toBe("browser");
  await step(() => socket.status(true, { source: "browser", inUse: true }));
  expect(socket.texts()).toEqual(['{"type":"start"}']);
  await step(() => {
    socket.message({ type: "camera-stopped", reason: "replaced" });
    socket.status(false, { source: "video" });
  });
  expect(camera.camera?.source).toBe("video");
  expect(camera.cameraError).toBeNull();
  expect(camera.browserCameraState).toBe("idle");
  // With the feed gone, an owner status with no session gets the guard's stop again.
  await step(() => socket.status(true, { source: "browser" }));
  expect(socket.texts()).toEqual(['{"type":"start"}', '{"type":"stop"}']);
});

test("a refused source change shows the message for its code", async () => {
  putResponse = () => json({ ok: false, code: "no-video", error: "no video stored" }, 409);
  await mount();
  await step(() => camera.setCameraSource({ kind: "video" }));
  expect(camera.cameraError).toBe("No camera video is set. Upload a video first.");
  putResponse = () => json({ ok: false, error: "plain" }, 404);
  await step(() => camera.setCameraSource({ kind: "image" }));
  expect(camera.cameraError).toBe("plain");
});

test("a status that leaves environment mode closes the socket and ends the feed", async () => {
  await mount();
  const socket = FakeSocket.all[0]!;
  await step(() => socket.attach());
  await step(() => camera.startBrowserCamera());
  await step(() => socket.status(true, { source: "browser", inUse: true }));
  await step(() =>
    socket.status(false, { mode: "imagefile", liveSupported: true, emulatorRestartRequired: true }),
  );
  expect(socket.readyState).toBe(3);
  expect(camera.browserCameraState).toBe("idle");
  expect(browser.track.stops).toBe(1);
});

test("a device change stops the feed, disables it, and opens a new socket", async () => {
  await mount();
  const socket = FakeSocket.all[0]!;
  await step(() => socket.attach());
  await step(() => camera.startBrowserCamera());
  await step(() => socket.status(true, { source: "browser", inUse: true }));
  await act(async () => renderer!.update(<Harness device="emulator-5556" />));
  await act(settle);
  expect(socket.texts()).toEqual(['{"type":"start"}', '{"type":"stop"}']);
  expect(socket.readyState).toBe(3);
  expect(browser.track.stops).toBe(1);
  expect(camera.browserCameraState).toBe("idle");
  expect(FakeSocket.all.at(-1)!.url).toContain("device=emulator-5556");
});

test("unmount releases the camera and closes the socket", async () => {
  await mount();
  const socket = FakeSocket.all[0]!;
  await step(() => socket.attach());
  await step(() => camera.startBrowserCamera());
  await step(() => socket.status(true, { source: "browser", inUse: true }));
  await act(async () => renderer!.unmount());
  renderer = null;
  expect(browser.track.stops).toBe(1);
  expect(socket.readyState).toBe(3);
  expect(socket.texts().at(-1)).toBe('{"type":"stop"}');
});

test("unmount while getUserMedia permission is pending stops the late tracks and sends nothing", async () => {
  let grant!: (stream: typeof browser.stream) => void;
  browser.getUserMedia = () =>
    new Promise((resolve) => {
      grant = resolve;
    });
  await mount();
  const socket = FakeSocket.all[0]!;
  await step(() => socket.attach());
  await step(() => camera.startBrowserCamera());
  expect(camera.browserCameraState).toBe("requesting");

  await act(async () => renderer!.unmount());
  renderer = null;
  expect(socket.readyState).toBe(3);
  expect(socket.texts()).toEqual([]);

  await step(() => grant(browser.stream));
  expect(browser.track.stops).toBe(1);
  expect(socket.texts()).toEqual([]);
});

test("reconnect storm backs off exponentially to 30 s, resets on attach, and cancels on unmount", async () => {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const scheduled: { id: number; ms: number; callback: () => void; cleared: boolean }[] = [];
  let nextId = 1;
  stubGlobal("setTimeout", (callback: () => void, ms = 0) => {
    // Only intercept the hook's socket retry timers (>= 1000 ms); let settle()'s 0 ms timer run.
    if (ms < 1000) return realSetTimeout(callback, ms);
    const entry = { id: nextId++, ms, callback, cleared: false };
    scheduled.push(entry);
    return entry.id;
  });
  stubGlobal("clearTimeout", (handle: unknown) => {
    const entry = scheduled.find((item) => item.id === handle);
    if (entry) entry.cleared = true;
    else realClearTimeout(handle as ReturnType<typeof setTimeout>);
  });

  await mount();
  expect(FakeSocket.all).toHaveLength(1);

  const delays: number[] = [];
  for (let attempt = 0; attempt < 7; attempt++) {
    await step(() => FakeSocket.all.at(-1)!.close(1006));
    const timer = scheduled.at(-1)!;
    delays.push(timer.ms);
    await step(() => timer.callback());
  }
  expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  expect(FakeSocket.all).toHaveLength(8);

  // A successful attach resets the backoff to 1000 ms.
  await step(() => FakeSocket.all.at(-1)!.attach());
  await step(() => FakeSocket.all.at(-1)!.close(1006));
  const afterAttach = scheduled.at(-1)!;
  expect(afterAttach.ms).toBe(1000);

  // Unmounting cancels the pending retry timer so no socket opens afterward.
  await act(async () => renderer!.unmount());
  renderer = null;
  expect(afterAttach.cleared).toBe(true);
});

test("switching from an environment emulator to an imagefile emulator never opens a socket for the new device", async () => {
  await mount({ device: "emulator-5554" });
  expect(FakeSocket.all).toHaveLength(1);
  await step(() => FakeSocket.all[0]!.attach());

  cameraBody = {
    supported: true,
    ...cameraStatus({ mode: "imagefile", liveSupported: false, source: "placeholder" }),
  };
  await act(async () => renderer!.update(<Harness device="emulator-5556" />));
  await act(settle);

  expect(FakeSocket.all.filter((socket) => socket.url.includes("emulator-5556"))).toHaveLength(0);
});

/** A fetch answer that the test sends later. */
function deferred() {
  let answer!: (response: Response) => void;
  const promise = new Promise<Response>((resolve) => {
    answer = resolve;
  });
  return { promise, answer };
}

async function streamingFeed() {
  await mount();
  const socket = FakeSocket.all[0]!;
  await step(() => socket.attach());
  await step(() => camera.startBrowserCamera());
  await step(() => socket.status(true, { source: "browser", inUse: true }));
  expect(camera.browserCameraState).toBe("streaming");
  return socket;
}

test("a refused source change keeps this page's feed running and sends no stop", async () => {
  putResponse = () => json({ ok: false, code: "no-video", error: "no video stored" }, 409);
  const socket = await streamingFeed();
  await step(() => camera.setCameraSource({ kind: "video" }));
  expect(camera.cameraError).toBe("No camera video is set. Upload a video first.");
  expect(camera.browserCameraState).toBe("streaming");
  expect(browser.track.stops).toBe(0);
  const frames = socket.frames().length;
  await step(() => browser.clock.advance(200));
  expect(socket.frames().length).toBeGreaterThan(frames);
  expect(socket.texts()).toEqual(['{"type":"start"}']);
  // The change was refused, so a later loss of the feed is a real one and shows its message.
  await step(() => {
    socket.message({ type: "camera-stopped", reason: "replaced" });
    socket.status(false, { source: "browser" });
  });
  expect(camera.cameraError).toContain("another source or tab");
});

test("only the latest source change applies its answer", async () => {
  const answers = [deferred(), deferred()];
  let calls = 0;
  putResponse = () => answers[calls++]!.promise;
  await mount();
  await step(() => camera.setCameraSource({ kind: "image" }));
  await step(() => camera.setCameraSource({ kind: "video" }));
  await step(() =>
    answers[1]!.answer(json({ ok: true, camera: { ...cameraBody, source: "video" } })),
  );
  expect(camera.camera?.source).toBe("video");
  await step(() =>
    answers[0]!.answer(json({ ok: true, camera: { ...cameraBody, source: "image" } })),
  );
  expect(camera.camera?.source).toBe("video");
  expect(camera.cameraError).toBeNull();
});

test("a stale source change failure does not show its error", async () => {
  const answers = [deferred(), deferred()];
  let calls = 0;
  putResponse = () => answers[calls++]!.promise;
  await mount();
  await step(() => camera.setCameraSource({ kind: "video" }));
  await step(() => camera.setCameraSource({ kind: "image" }));
  await step(() =>
    answers[1]!.answer(json({ ok: true, camera: { ...cameraBody, source: "image" } })),
  );
  await step(() => answers[0]!.answer(json({ ok: false, code: "no-video", error: "x" }, 409)));
  expect(camera.cameraError).toBeNull();
});

test("an HTTP read that answers after the socket attached keeps the socket's status", async () => {
  await mount();
  const socket = FakeSocket.all[0]!;
  const read = deferred();
  stubGlobal("fetch", async () => read.promise);
  // The socket has not attached yet, so the poll reads over HTTP.
  await step(() => polls[0]!());
  await step(() => socket.attach({ source: "video" }));
  expect(camera.camera?.source).toBe("video");
  await step(() =>
    read.answer(json({ ok: true, camera: { ...cameraBody, source: "placeholder" } })),
  );
  expect(camera.camera?.source).toBe("video");
});

test("a new image while this page streams replaces the feed with no error", async () => {
  const socket = await streamingFeed();
  await step(() => camera.setCameraImage("back", new Blob(["png"], { type: "image/png" })));
  const post = fetches.find((call) => call.method === "POST")!;
  expect(post.url).toContain("/api/camera/image?facing=back");
  await step(() => {
    socket.message({ type: "camera-stopped", reason: "replaced" });
    socket.status(false, { source: "image" });
  });
  expect(camera.browserCameraState).toBe("idle");
  expect(camera.cameraError).toBeNull();
  expect(socket.texts()).toEqual(['{"type":"start"}']);
});

test("in environment mode an image write updates both facings, which share one image", async () => {
  const feeds = (digest: string) =>
    (["back", "front"] as const).map((facing) => ({
      facing,
      present: true,
      placeholder: false,
      digest,
    }));
  cameraBody = {
    supported: true,
    ...cameraStatus({ source: "image", feeds: feeds("old") as any }),
  };
  await mount();
  expect(camera.camera?.feeds.map((feed) => feed.imageUrl)).toEqual([
    expect.stringContaining("v=old"),
    expect.stringContaining("v=old"),
  ]);
  cameraBody = {
    supported: true,
    ...cameraStatus({ source: "image", feeds: feeds("new") as any }),
  };
  await step(() => camera.setCameraImage("back", new Blob(["png"], { type: "image/png" })));
  expect(camera.camera?.feeds.map((feed) => feed.imageUrl)).toEqual([
    expect.stringContaining("v=new"),
    expect.stringContaining("v=new"),
  ]);
});

test("another client's upload reaches a viewer with an attached socket through camera-status", async () => {
  // LLP 0008: serve-emu broadcasts camera-status when the stored image changes, also when the
  // source stays `image`. A viewer with an attached socket does not poll, so this is its update.
  const feeds = (digest: string) =>
    (["back", "front"] as const).map((facing) => ({
      facing,
      present: true,
      placeholder: false,
      digest,
    }));
  await mount();
  const socket = FakeSocket.all[0]!;
  await step(() => socket.attach({ source: "image", feeds: feeds("old") as any }));
  expect(camera.camera?.feeds.map((feed) => feed.imageUrl)).toEqual([
    expect.stringContaining("v=old"),
    expect.stringContaining("v=old"),
  ]);
  const before = reads();
  await step(() => socket.status(false, { source: "image", feeds: feeds("new") as any }));
  expect(camera.camera?.feeds.map((feed) => feed.imageUrl)).toEqual([
    expect.stringContaining("v=new"),
    expect.stringContaining("v=new"),
  ]);
  expect(reads()).toBe(before);
});

test("a physical device asks for an emulator, not an emulator update", async () => {
  cameraBody = {
    supported: false,
    ...cameraStatus({ mode: null, liveSupported: false, source: "placeholder", inUse: null }),
  };
  await mount();
  expect(FakeSocket.all).toHaveLength(0);
  await step(() => camera.startBrowserCamera());
  expect(camera.cameraError).toBe("The camera feed needs an Android emulator.");
});

test("a current serve-emu with an old emulator asks for an emulator update", async () => {
  cameraBody = {
    supported: true,
    ...cameraStatus({ mode: "imagefile", liveSupported: false, source: "placeholder" }),
  };
  await mount();
  await step(() => camera.startBrowserCamera());
  expect(camera.cameraError).toContain("36.6.11");
});

test("setCameraSource and setCameraImage cancel a requesting session immediately", async () => {
  let grant!: (stream: typeof browser.stream) => void;
  browser.getUserMedia = () =>
    new Promise((resolve) => {
      grant = resolve;
    });
  await mount();
  const socket = FakeSocket.all[0]!;
  await step(() => socket.attach());
  await step(() => camera.startBrowserCamera());
  expect(camera.browserCameraState).toBe("requesting");

  await step(() => camera.setCameraSource({ kind: "image" }));
  expect(camera.browserCameraState).toBe("idle");
  // Late permission grant must release tracks immediately and never send start.
  await step(() => grant(browser.stream));
  expect(browser.track.stops).toBe(1);
  expect(socket.texts()).toEqual([]);

  // Same for setCameraImage while requesting.
  const secondTrack = createFakeBrowser().track;
  const secondStream = { getTracks: () => [secondTrack] } as unknown as typeof browser.stream;
  let grantSecond!: (stream: typeof browser.stream) => void;
  browser.getUserMedia = () =>
    new Promise((resolve) => {
      grantSecond = resolve;
    });
  await step(() => camera.startBrowserCamera());
  expect(camera.browserCameraState).toBe("requesting");
  await step(() => camera.setCameraImage("back", new Blob(["png"], { type: "image/png" })));
  expect(camera.browserCameraState).toBe("idle");
  await step(() => grantSecond(secondStream));
  expect(secondTrack.stops).toBe(1);
  expect(socket.texts()).toEqual([]);
});

test("handover tokens keep newer source changes protected when an earlier one fails, and clean up on network error", async () => {
  const answers = [deferred(), deferred()];
  let calls = 0;
  putResponse = () => answers[calls++]!.promise;
  const socket = await streamingFeed();

  await step(() => camera.setCameraSource({ kind: "video" }));
  await step(() => camera.setCameraSource({ kind: "image" }));
  // Earlier request fails with 409 no-video — must NOT clear the newer request's handover token.
  await step(() => answers[0]!.answer(json({ ok: false, code: "no-video", error: "none" }, 409)));
  await step(() =>
    answers[1]!.answer(json({ ok: true, camera: { ...cameraBody, source: "image" } })),
  );
  await step(() => {
    socket.message({ type: "camera-stopped", reason: "replaced" });
    socket.status(false, { source: "image" });
  });
  expect(camera.browserCameraState).toBe("idle");
  expect(camera.cameraError).toBeNull();

  // Network rejection (.catch) cleans up its own handover token so later external loss shows an error.
  browser.getUserMedia = async () => new FakeStream();
  await step(() => camera.startBrowserCamera());
  await step(() => socket.status(true, { source: "browser", inUse: true }));
  expect(camera.browserCameraState).toBe("streaming");
  putResponse = () => Promise.reject(new Error("offline"));
  await step(() => camera.setCameraSource({ kind: "image" }));
  expect(camera.cameraError).toBe("Camera update failed");
  await step(() => {
    socket.message({ type: "camera-stopped", reason: "replaced" });
    socket.status(false, { source: "browser" });
  });
  expect(camera.cameraError).toContain("another source or tab");
});

test("reload-failed keeps handover so camera-stopped(replaced) does not overwrite the reload-failed error", async () => {
  putResponse = () => json({ ok: false, code: "reload-failed", error: "raw grpc failure" }, 502);
  const socket = await streamingFeed();
  await step(() => camera.setCameraSource({ kind: "image" }));
  expect(camera.cameraError).toBe("The emulator refused the camera change.");
  await step(() => {
    socket.message({ type: "camera-stopped", reason: "replaced" });
    socket.status(false, { source: "placeholder" });
  });
  expect(camera.browserCameraState).toBe("idle");
  expect(camera.cameraError).toBe("The emulator refused the camera change.");
});

test("startBrowserCamera checks liveSupported even in environment mode without opening getUserMedia", async () => {
  cameraBody = {
    supported: true,
    ...cameraStatus({ mode: "environment", liveSupported: false, source: "placeholder" }),
  };
  await mount();
  await step(() => FakeSocket.all[0]!.attach({ mode: "environment", liveSupported: false }));
  await step(() => camera.startBrowserCamera());
  expect(camera.cameraError).toContain("36.6.11");
  expect(camera.browserCameraState).toBe("idle");
  expect(browser.constraints).toEqual([]);
});

test("stale PUT and POST responses do not clobber fresher attached socket camera-status", async () => {
  const putDeferred = deferred();
  const postDeferred = deferred();
  stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    fetches.push({
      url: String(input),
      method,
      body: init.body,
      headers: new Headers(init.headers),
    });
    if (method === "PUT") return putDeferred.promise;
    if (method === "POST") return postDeferred.promise;
    return json({ ok: true, camera: cameraBody });
  });
  await mount();
  const socket = FakeSocket.all[0]!;
  await step(() => socket.attach({ source: "placeholder" }));

  // PUT starts, then socket pushes a newer source ("webcam"), then stale PUT ("image") resolves.
  await step(() => camera.setCameraSource({ kind: "image" }));
  await step(() => socket.status(false, { source: "webcam", webcamId: "host-1" }));
  expect(camera.camera?.source).toBe("webcam");
  await step(() =>
    putDeferred.answer(json({ ok: true, camera: { ...cameraBody, source: "image" } })),
  );
  expect(camera.camera?.source).toBe("webcam");

  // POST starts, then socket pushes newer feeds ("v2"), then stale POST ("v1") resolves.
  const feeds = (digest: string) =>
    (["back", "front"] as const).map((facing) => ({
      facing,
      present: true,
      placeholder: false,
      digest,
    }));
  await step(() => camera.setCameraImage("back", new Blob(["png"], { type: "image/png" })));
  await step(() => socket.status(false, { source: "image", feeds: feeds("v2") as any }));
  await step(() =>
    postDeferred.answer(
      json({ ok: true, camera: { ...cameraBody, source: "image", feeds: feeds("v1") } }),
    ),
  );
  expect(camera.camera?.feeds.map((feed) => feed.imageUrl)).toEqual([
    expect.stringContaining("v=v2"),
    expect.stringContaining("v=v2"),
  ]);
});

test("setCameraSource guards against olderServer and non-emulators without issuing PUT", async () => {
  cameraBody = {
    supported: true,
    wiredAtLaunch: true,
    feeds: [],
  };
  await mount();
  await step(() => camera.setCameraSource({ kind: "image" }));
  expect(camera.cameraError).toContain("Update serve-emu");
  expect(fetches.filter((call) => call.method === "PUT")).toHaveLength(0);

  cameraBody = {
    supported: false,
    ...cameraStatus({ mode: null, liveSupported: false, source: "placeholder", inUse: null }),
  };
  await act(async () => renderer!.update(<Harness device="physical-1" />));
  await act(settle);
  await step(() => camera.setCameraSource({ kind: "image" }));
  expect(camera.cameraError).toBe("The camera feed needs an Android emulator.");
  expect(fetches.filter((call) => call.method === "PUT")).toHaveLength(0);
});

test("writeCameraImage maps backend error codes with codedErrorMessage", async () => {
  stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    fetches.push({
      url: String(input),
      method,
      body: init.body,
      headers: new Headers(init.headers),
    });
    if (method === "POST") {
      return json({ ok: false, code: "reload-failed", error: "raw grpc detail" }, 502);
    }
    return json({ ok: true, camera: cameraBody });
  });
  await mount();
  await step(() => camera.setCameraImage("back", new Blob(["png"], { type: "image/png" })));
  expect(camera.cameraError).toBe("The emulator refused the camera change.");
});

test("in environment mode socket camera-status updates both facings together during an upload", async () => {
  const feeds = (digest: string) =>
    (["back", "front"] as const).map((facing) => ({
      facing,
      present: true,
      placeholder: false,
      digest,
    }));
  const postDeferred = deferred();
  stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    fetches.push({
      url: String(input),
      method,
      body: init.body,
      headers: new Headers(init.headers),
    });
    if (method === "POST") return postDeferred.promise;
    return json({ ok: true, camera: cameraBody });
  });
  cameraBody = {
    supported: true,
    ...cameraStatus({ source: "image", feeds: feeds("old") as any }),
  };
  await mount();
  const socket = FakeSocket.all[0]!;
  await step(() => socket.attach({ source: "image", feeds: feeds("old") as any }));

  await step(() => camera.setCameraImage("back", new Blob(["png"], { type: "image/png" })));
  // While POST ?facing=back is in flight, socket broadcasts the shared image update for both facings.
  await step(() => socket.status(false, { source: "image", feeds: feeds("new") as any }));
  expect(camera.camera?.feeds.map((feed) => feed.imageUrl)).toEqual([
    expect.stringContaining("v=new"),
    expect.stringContaining("v=new"),
  ]);
  await step(() =>
    postDeferred.answer(
      json({ ok: true, camera: { ...cameraBody, source: "image", feeds: feeds("new") } }),
    ),
  );
});

test("permanent 1008 refusals before attach do not retry, while transient closes still retry", async () => {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const scheduled: { id: number; ms: number; callback: () => void }[] = [];
  let nextId = 1;
  stubGlobal("setTimeout", (callback: () => void, ms = 0) => {
    if (ms < 1000) return realSetTimeout(callback, ms);
    const entry = { id: nextId++, ms, callback };
    scheduled.push(entry);
    return entry.id;
  });
  stubGlobal("clearTimeout", (handle: unknown) => {
    if (!scheduled.some((item) => item.id === handle)) {
      realClearTimeout(handle as ReturnType<typeof setTimeout>);
    }
  });

  // 1008 with no refusal (Unauthorized) -> no retry.
  await mount({ device: "emu-unauth" });
  await step(() => FakeSocket.all.at(-1)!.close(1008));
  expect(scheduled).toHaveLength(0);

  // 1008 forbidden-origin before attach -> no retry.
  await act(async () => renderer!.update(<Harness device="emu-origin" />));
  await act(settle);
  await step(() => {
    const s = FakeSocket.all.at(-1)!;
    s.message({ type: "error", code: "forbidden-origin", error: "forbidden" });
    s.close(1008);
  });
  expect(scheduled).toHaveLength(0);

  // 1008 not-emulator before attach -> no retry.
  await act(async () => renderer!.update(<Harness device="emu-not-emu" />));
  await act(settle);
  await step(() => {
    const s = FakeSocket.all.at(-1)!;
    s.message({ type: "error", code: "not-emulator", error: "not emulator" });
    s.close(1008);
  });
  expect(scheduled).toHaveLength(0);

  // 1008 device-unavailable before attach -> retries.
  await act(async () => renderer!.update(<Harness device="emu-unavail" />));
  await act(settle);
  await step(() => {
    const s = FakeSocket.all.at(-1)!;
    s.message({ type: "error", code: "device-unavailable", error: "unavailable" });
    s.close(1008);
  });
  expect(scheduled).toHaveLength(1);

  // 1008 after attach -> retries.
  await step(() => scheduled.at(-1)!.callback());
  await step(() => {
    const s = FakeSocket.all.at(-1)!;
    s.attach();
    s.close(1008);
  });
  expect(scheduled).toHaveLength(2);

  // 1001 and 1011 before attach -> retry.
  await step(() => scheduled.at(-1)!.callback());
  await step(() => FakeSocket.all.at(-1)!.close(1001));
  expect(scheduled).toHaveLength(3);
  await step(() => scheduled.at(-1)!.callback());
  await step(() => FakeSocket.all.at(-1)!.close(1011));
  expect(scheduled).toHaveLength(4);
});

test("browserCameraState and cameraError are scope-tagged on device switch, and stopBrowserCamera clears cameraError", async () => {
  const observed: { device: string; state: string; error: string | null }[] = [];
  function ObservingHarness({ device }: { device: string }) {
    const scopeRef = useRef(device);
    scopeRef.current = device;
    camera = useAndroidCamera({
      active: true,
      baseUrl: BASE,
      device,
      scope: device,
      scopeRef,
      token: "secret",
      WebSocket: FakeSocket,
      browserEnvironment: browser.environment,
    });
    observed.push({ device, state: camera.browserCameraState, error: camera.cameraError });
    return null;
  }

  await act(async () => {
    renderer = create(<ObservingHarness device="emulator-5554" />);
  });
  await act(settle);
  const socket = FakeSocket.all[0]!;
  await step(() => socket.attach());
  await step(() => camera.startBrowserCamera());
  await step(() => socket.status(true, { source: "browser", inUse: true }));
  await step(() => socket.message({ type: "error", code: "bad-frame", error: "bad frame" }));
  expect(camera.browserCameraState).toBe("streaming");
  expect(camera.cameraError).toBe("The device refused a camera frame.");

  // Switch device: the VERY FIRST render for emulator-5556 must see idle + null error.
  observed.length = 0;
  await act(async () => renderer!.update(<ObservingHarness device="emulator-5556" />));
  await act(settle);
  const firstRenderForNewDevice = observed.find((entry) => entry.device === "emulator-5556")!;
  expect(firstRenderForNewDevice).toEqual({
    device: "emulator-5556",
    state: "idle",
    error: null,
  });

  // stopBrowserCamera clears cameraError.
  browser.getUserMedia = async () => new FakeStream();
  const nextSocket = FakeSocket.all.at(-1)!;
  await step(() => nextSocket.attach());
  await step(() => camera.startBrowserCamera());
  await step(() => nextSocket.status(true, { source: "browser", inUse: true }));
  await step(() => nextSocket.message({ type: "error", code: "bad-frame", error: "bad frame" }));
  expect(camera.cameraError).toBe("The device refused a camera frame.");
  await step(() => camera.stopBrowserCamera());
  expect(camera.cameraError).toBeNull();
});

test("setCameraSource while start is already on the wire keeps handover armed without a racing WS stop", async () => {
  await mount();
  const socket = FakeSocket.all[0]!;
  await step(() => socket.attach());
  await step(() => camera.startBrowserCamera());
  expect(camera.browserCameraState).toBe("requesting");
  expect(socket.texts()).toEqual(['{"type":"start"}']);

  // start is already on the wire, so setCameraSource must NOT send a racing WS stop.
  await step(() => camera.setCameraSource({ kind: "image" }));
  expect(socket.texts()).toEqual(['{"type":"start"}']);
  expect(camera.browserCameraState).toBe("requesting");
  expect(browser.track.stops).toBe(0);

  // Backend processes start (owner: true), then PUT /api/camera/source evicts it (replaced).
  await step(() => {
    socket.status(true, { source: "browser", inUse: true });
    socket.message({ type: "camera-stopped", reason: "replaced" });
    socket.status(false, { source: "image" });
  });
  expect(camera.browserCameraState).toBe("idle");
  expect(camera.cameraError).toBeNull();
  expect(browser.track.stops).toBe(1);
  expect(socket.texts()).toEqual(['{"type":"start"}']);
});

test("setCameraSource while getUserMedia is pending cancels immediately via cancelIfPending with no WS stop", async () => {
  let grant!: (stream: typeof browser.stream) => void;
  browser.getUserMedia = () =>
    new Promise((resolve) => {
      grant = resolve;
    });
  await mount();
  const socket = FakeSocket.all[0]!;
  await step(() => socket.attach());
  await step(() => camera.startBrowserCamera());
  expect(camera.browserCameraState).toBe("requesting");
  expect(socket.texts()).toEqual([]);

  await step(() => camera.setCameraSource({ kind: "image" }));
  expect(camera.browserCameraState).toBe("idle");
  expect(camera.cameraError).toBeNull();
  expect(socket.texts()).toEqual([]);

  await step(() => grant(browser.stream));
  expect(browser.track.stops).toBe(1);
  expect(socket.texts()).toEqual([]);
});

test("in-flight pre-stop camera-status(owner: true) after stopBrowserCamera does not send a duplicate stop", async () => {
  // Case 1: stopped while streaming (owner was true).
  const socket = await streamingFeed();
  await step(() => camera.stopBrowserCamera());
  expect(camera.browserCameraState).toBe("idle");
  expect(socket.texts()).toEqual(['{"type":"start"}', '{"type":"stop"}']);

  // Pre-stop owner: true arrives while stop release is in flight -> no duplicate stop.
  await step(() => socket.status(true, { source: "browser", inUse: true }));
  expect(socket.texts()).toEqual(['{"type":"start"}', '{"type":"stop"}']);

  // Release arrives.
  await step(() => {
    socket.message({ type: "camera-stopped", reason: "stopped" });
    socket.status(false, { source: "placeholder" });
  });
  expect(socket.texts()).toEqual(['{"type":"start"}', '{"type":"stop"}']);

  // Case 2: stopped while start was still in flight on the wire.
  browser.getUserMedia = async () => new FakeStream();
  await step(() => camera.startBrowserCamera());
  expect(socket.texts()).toEqual(['{"type":"start"}', '{"type":"stop"}', '{"type":"start"}']);
  await step(() => camera.stopBrowserCamera());
  expect(socket.texts()).toEqual([
    '{"type":"start"}',
    '{"type":"stop"}',
    '{"type":"start"}',
    '{"type":"stop"}',
  ]);

  // Msg #1's owner: true arrives before msg #2's camera-stopped -> promotes without sending another stop.
  await step(() => socket.status(true, { source: "browser", inUse: true }));
  expect(socket.texts()).toEqual([
    '{"type":"start"}',
    '{"type":"stop"}',
    '{"type":"start"}',
    '{"type":"stop"}',
  ]);
});

import { afterEach, expect, mock, test } from "bun:test";
import * as React from "react";

type Effect = { deps: readonly unknown[]; cleanup?: () => void };
const slots: unknown[] = [];
let slot = 0;
let pendingEffects: (() => void)[] = [];
let setters = 0;
let stops = 0;
const hostActions: string[] = [];
const hostActionParams: Record<string, string | undefined>[] = [];
const failingActions: string[] = [];
const throwingActions: string[] = [];
let failureStderr = "the webcam is busy";
const actionGates = new Map<string, Promise<void>>();
const frameStops: string[] = [];
let status: unknown = null;
let poll: (() => void) | undefined;
let pagehide: (() => void) | undefined;
type OpenOptions = { udid: string; signal: AbortSignal; onError: (message: string) => void };
type TestSession = {
  label: string;
  start(): void;
  pause(): void;
  resume?(): void;
  stop(): void;
};
const defaultOpenCamera = async (_options?: OpenOptions): Promise<TestSession> => ({
  label: "Test camera",
  start() {},
  pause() {},
  resume() {},
  stop() {
    stops++;
  },
});
let openCamera = defaultOpenCamera;
const cleanups: (() => void)[] = [];
const same = (left: readonly unknown[] | undefined, right: readonly unknown[]) =>
  !!left &&
  left.length === right.length &&
  left.every((value, index) => Object.is(value, right[index]));

mock.module("react", () => ({
  ...React,
  useState<T>(initial: T | (() => T)) {
    const index = slot++;
    if (!(index in slots))
      slots[index] = typeof initial === "function" ? (initial as () => T)() : initial;
    return [
      slots[index],
      (next: T | ((current: T) => T)) => {
        setters++;
        slots[index] =
          typeof next === "function" ? (next as (current: T) => T)(slots[index] as T) : next;
      },
    ];
  },
  useRef<T>(initial: T) {
    const index = slot++;
    if (!(index in slots)) slots[index] = { current: initial };
    return slots[index];
  },
  useCallback<T>(callback: T, deps: readonly unknown[]) {
    const index = slot++;
    const previous = slots[index] as { callback: T; deps: readonly unknown[] } | undefined;
    if (!same(previous?.deps, deps)) slots[index] = { callback, deps };
    return (slots[index] as { callback: T }).callback;
  },
  useEffect(effect: () => void | (() => void), deps: readonly unknown[]) {
    const index = slot++;
    const previous = slots[index] as Effect | undefined;
    if (same(previous?.deps, deps)) return;
    pendingEffects.push(() => {
      previous?.cleanup?.();
      const cleanup = effect() || undefined;
      slots[index] = { deps, cleanup };
      if (cleanup) cleanups.push(cleanup);
    });
  },
}));
let switchGate: Promise<void> | null = null;
mock.module("../../socket/client-control", () => ({
  runHostAction: async (action: string, params: Record<string, string | undefined> = {}) => {
    hostActions.push(action);
    hostActionParams.push(params);
    if (action === "camera.switch" && switchGate) await switchGate;
    await actionGates.get(action);
    if (throwingActions[0] === action) {
      throwingActions.shift();
      throw new Error("the host action failed");
    }
    if (failingActions[0] === action) {
      failingActions.shift();
      return { exitCode: 1, stdout: "", stderr: failureStderr };
    }
    const stdout = action === "camera.listWebcams" ? "cam-1\tStudio Display Camera\n" : "";
    return { exitCode: 0, stdout, stderr: "" };
  },
  stopCameraFrames(udid: string) {
    frameStops.push(udid);
  },
}));
type HeldCamera = {
  udid: string;
  session: { label: string; start(): void; pause(): void; stop(): void };
  abort: AbortController;
};
let heldCamera: HeldCamera | null = null;
let cameraSupported = true;
let failedCameraMessage: string | null = null;
type FailureListener = (udid: string, abort: AbortController, message: string) => void;
const failureListeners = new Set<FailureListener>();
mock.module("../../client/utils/browser-camera", () => ({
  BROWSER_CAMERA_FRAME_BLOCKED: "frame blocked",
  BROWSER_CAMERA_UNSUPPORTED: "unsupported",
  browserCameraSupported: () => cameraSupported,
  browserCameraErrorMessage: (error: unknown) =>
    error instanceof Error ? error.message : String(error),
  takeBrowserCameraFailure: (_udid: string) => {
    const message = failedCameraMessage;
    failedCameraMessage = null;
    return message;
  },
  startBrowserCamera: (options: OpenOptions) => openCamera(options),
  heldBrowserCamera: (udid: string) => (heldCamera && heldCamera.udid === udid ? heldCamera : null),
  holdBrowserCamera: (value: HeldCamera) => {
    heldCamera = value;
  },
  releaseBrowserCamera: (udid: string) => {
    if (heldCamera && heldCamera.udid === udid) heldCamera = null;
  },
  stopBrowserCameraExcept: (udid: string) => {
    if (heldCamera && heldCamera.udid !== udid) {
      heldCamera.session.stop();
      heldCamera = null;
    }
  },
  reportBrowserCameraFailure: (udid: string, abort: AbortController, message: string) => {
    if (heldCamera && heldCamera.abort === abort) {
      heldCamera = null;
      if (failureListeners.size === 0) failedCameraMessage = message;
    }
    for (const listener of Array.from(failureListeners)) listener(udid, abort, message);
  },
  onBrowserCameraFailure: (listener: FailureListener) => {
    failureListeners.add(listener);
    return () => {
      failureListeners.delete(listener);
    };
  },
}));
mock.module("../../client/utils/drop", () => ({
  fileExtension: (file: File) => file.name.split(".").pop() ?? "",
  uploadFileToTmp: async (file: File) => `/tmp/${file.name}`,
}));
let frameBlocked = false;
const frameRequests: string[] = [];
mock.module("../../client/utils/frame-permission", () => ({
  framePolicyBlocks: () => frameBlocked,
  requestFramePermission: (permission: string) => {
    frameRequests.push(permission);
  },
}));
const globals = globalThis as Record<string, unknown>;
globals.window = {
  __SIM_PREVIEW__: { cameraStatusEndpoint: "/status" },
  addEventListener(name: string, callback: () => void) {
    if (name === "pagehide") pagehide = callback;
  },
  removeEventListener() {},
};
globals.document = { visibilityState: "visible", addEventListener() {}, removeEventListener() {} };
// Replies queued here answer status reads first, then reads fall back to `status`.
const statusReplies: unknown[] = [];
let statusReads = 0;
globals.fetch = async () => {
  statusReads++;
  const reply = statusReplies.length > 0 ? statusReplies.shift() : status;
  return reply === null ? new Response("unavailable", { status: 503 }) : Response.json(reply);
};
globals.setInterval = (callback: () => void) => {
  poll = callback;
  return 1;
};
globals.clearInterval = () => {
  poll = undefined;
};
const { CameraTool } = await import("../../client/components/camera-tool");
const { reportBrowserCameraFailure } = await import("../../client/utils/browser-camera");
let tree: unknown;
function render() {
  slot = 0;
  pendingEffects = [];
  tree = CameraTool({ udid: "DEVICE-A" });
  for (const effect of pendingEffects) effect();
}
function findProps(
  node: unknown,
  key: string,
  value: unknown,
): Record<string, unknown> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findProps(child, key, value);
      if (found) return found;
    }
  }
  if (node && typeof node === "object" && "props" in node) {
    const props = node.props as Record<string, unknown>;
    if (props[key] === value) return props;
    return findProps(props.children, key, value);
  }
}
// The status pill renders in the section's summary, not its children.
const pill = (state: string) =>
  findProps((tree as { props: { summary: unknown } }).props.summary, "state", state);
function click(key: string, value: string) {
  const props = findProps(tree, key, value);
  expect(props).toBeDefined();
  (props!.onClick as () => void)();
}
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  // Unmounting can queue stopCameraFrames behind pending commands; let it land in this test.
  await flush();
  slots.length = 0;
  setters = 0;
  stops = 0;
  status = null;
  statusReplies.length = 0;
  statusReads = 0;
  hostActions.length = 0;
  hostActionParams.length = 0;
  failingActions.length = 0;
  throwingActions.length = 0;
  failureStderr = "the webcam is busy";
  actionGates.clear();
  frameStops.length = 0;
  cameraSupported = true;
  switchGate = null;
  heldCamera = null;
  failedCameraMessage = null;
  failureListeners.clear();
  openCamera = defaultOpenCamera;
  frameBlocked = false;
  frameRequests.length = 0;
});

test("a failed initial poll does not consume restoration", async () => {
  render();
  await flush();
  expect(setters).toBe(0);
  status = { alive: true, source: "image", arg: "/tmp/restored.png", mirror: "off" };
  poll?.();
  await flush();
  render();
  expect(findProps(tree, "fileName", "restored.png")).toBeDefined();
});

test("failed status polls preserve live browser tracks, explicit dead status stops them", async () => {
  status = { alive: true, connected: false, source: "stream", mirror: "off" };
  render();
  await flush();
  render();
  click("aria-label", "Choose camera source");
  render();
  click("children", "Browser camera");
  await flush();
  render();
  expect(findProps(tree, "webcamName", "Test camera")).toBeDefined();
  expect(stops).toBe(0);
  status = null;
  poll?.();
  await flush();
  expect(stops).toBe(0);
  status = { alive: false };
  poll?.();
  await flush();
  expect(stops).toBe(1);
});

test("pagehide cancels pending acquisition without leaving the panel busy", async () => {
  let complete!: (session: { label: string; start(): void; pause(): void; stop(): void }) => void;
  openCamera = () =>
    new Promise((resolve) => {
      complete = resolve;
    });
  status = { alive: false };
  render();
  await flush();
  render();
  click("aria-label", "Choose camera source");
  render();
  click("children", "Browser camera");
  render();
  click("aria-label", "Enable");
  render();
  expect(findProps(tree, "aria-label", "Cancel")).toBeDefined();
  pagehide?.();
  render();
  expect(findProps(tree, "aria-label", "Enable")).toBeDefined();
  expect(findProps(tree, "aria-label", "Choose camera source")?.disabled).toBe(false);
  complete({
    label: "Late camera",
    start() {},
    pause() {},
    stop() {
      stops++;
    },
  });
  await flush();
  expect(stops).toBe(1);
});

test("Cancel during permission acquisition does not disable another viewer's camera", async () => {
  let complete!: (session: { label: string; start(): void; pause(): void; stop(): void }) => void;
  openCamera = () =>
    new Promise((resolve) => {
      complete = resolve;
    });
  status = { alive: false };
  render();
  await flush();
  render();
  click("aria-label", "Choose camera source");
  render();
  click("children", "Browser camera");
  render();
  click("aria-label", "Enable");
  render();
  click("aria-label", "Cancel");
  render();
  expect(findProps(tree, "aria-label", "Enable")).toBeDefined();
  complete({
    label: "Late camera",
    start() {},
    pause() {},
    stop() {
      stops++;
    },
  });
  await flush();
  expect(stops).toBe(1);
  expect(hostActions).not.toContain("camera.stopWebcam");
  expect(hostActions).not.toContain("camera.inject");
});

test("closing the tools panel keeps the feed and the next mount adopts it", async () => {
  status = { alive: true, connected: true, source: "stream", mirror: "off" };
  render();
  await flush();
  render();
  click("aria-label", "Choose camera source");
  render();
  click("children", "Browser camera");
  await flush();
  render();
  expect(findProps(tree, "webcamName", "Test camera")).toBeDefined();

  for (const cleanup of cleanups.splice(0)) cleanup();
  expect(stops).toBe(0);

  slots.length = 0;
  render();
  await flush();
  render();
  expect(findProps(tree, "webcamName", "Test camera")).toBeDefined();
  expect(stops).toBe(0);

  pagehide?.();
  expect(stops).toBe(1);
});

test("a browser feed failure while the panel is closed appears when it reopens", async () => {
  status = { alive: true, connected: true, source: "stream", mirror: "off" };
  render();
  await flush();
  render();
  click("aria-label", "Choose camera source");
  render();
  click("children", "Browser camera");
  await flush();
  render();
  expect(heldCamera).not.toBeNull();

  for (const cleanup of cleanups.splice(0)) cleanup();
  reportBrowserCameraFailure("DEVICE-A", heldCamera!.abort, "The camera stopped.");
  slots.length = 0;
  render();
  await flush();
  render();
  expect(findProps(tree, "message", "The camera stopped.")).toBeDefined();

  for (const cleanup of cleanups.splice(0)) cleanup();
  slots.length = 0;
  render();
  await flush();
  render();
  expect(findProps(tree, "message", "The camera stopped.")).toBeUndefined();
});

test("a closed-panel failure is dropped when another session changed the source", async () => {
  status = { alive: true, connected: true, source: "stream", mirror: "off" };
  render();
  await flush();
  render();
  click("aria-label", "Choose camera source");
  render();
  click("children", "Browser camera");
  await flush();
  render();

  for (const cleanup of cleanups.splice(0)) cleanup();
  reportBrowserCameraFailure("DEVICE-A", heldCamera!.abort, "The camera stopped.");
  status = { alive: true, connected: true, source: "webcam", arg: "cam-1", mirror: "off" };
  slots.length = 0;
  render();
  await flush();
  render();
  expect(findProps(tree, "mode", "webcam")).toBeDefined();
  expect(findProps(tree, "message", "The camera stopped.")).toBeUndefined();
});

test("picking a webcam starts it even when the camera is disabled", async () => {
  status = { alive: false };
  render();
  await flush();
  render();
  click("aria-label", "Choose camera source");
  await flush();
  render();
  click("children", "Studio Display Camera");
  await flush();
  render();
  await flush();
  expect(hostActions.filter((action) => action === "camera.inject")).toEqual(["camera.inject"]);
  expect(hostActionParams.at(-1)?.target).toBe("cam-1");
});

test("picking a webcam on a running feed switches instead of enabling again", async () => {
  status = { alive: true, connected: true, source: "placeholder", mirror: "off" };
  render();
  await flush();
  render();
  click("aria-label", "Choose camera source");
  await flush();
  render();
  click("children", "Studio Display Camera");
  await flush();
  render();
  await flush();
  expect(hostActions).toContain("camera.switch");
  expect(hostActions).not.toContain("camera.inject");
});

test("a camera started elsewhere is shown, not switched to this panel's source", async () => {
  status = { alive: false };
  render();
  await flush();
  render();
  status = { alive: true, connected: true, source: "image", arg: "/tmp/face.png", mirror: "off" };
  poll?.();
  await flush();
  render();
  await flush();
  render();
  expect(hostActions).not.toContain("camera.switch");
  expect(findProps(tree, "fileName", "face.png")).toBeDefined();
});

for (const order of ["status first", "list first"]) {
  test(`a default webcam restored while the list loads stays the default (${order})`, async () => {
    status = { alive: false };
    render();
    await flush();
    render();
    status = { alive: true, connected: true, source: "webcam", mirror: "off" };
    if (order === "status first") {
      poll?.();
      await flush();
      click("aria-label", "Choose camera source");
    } else {
      click("aria-label", "Choose camera source");
      await flush();
      poll?.();
    }
    await flush();
    render();
    await flush();
    render();
    expect(hostActions).toContain("camera.listWebcams");
    expect(hostActions).not.toContain("camera.switch");
  });
}

async function failSwitchAwayFromBrowser(
  afterFailure: unknown,
  failedSwitches = 1,
  readsAfterFailure: unknown[] = [],
) {
  status = { alive: true, connected: true, source: "stream", mirror: "off" };
  render();
  await flush();
  render();
  click("aria-label", "Choose camera source");
  render();
  click("children", "Browser camera");
  await flush();
  render();
  expect(heldCamera).not.toBeNull();

  for (let i = 0; i < failedSwitches; i++) failingActions.push("camera.switch");
  status = afterFailure;
  click("aria-label", "Choose camera source");
  await flush();
  render();
  statusReplies.push(...readsAfterFailure);
  click("children", "Studio Display Camera");
  for (let i = 0; i < 4; i++) {
    await flush();
    render();
  }
  return hostActionParams.filter((_, i) => hostActions[i] === "camera.switch").map((p) => p.source);
}

test("switching away from the browser camera closes its stream only after the switch", async () => {
  openCamera = async () => ({
    label: "Test camera",
    start() {},
    pause() {
      hostActions.push("session.pause");
    },
    stop() {
      hostActions.push("session.stop");
    },
  });
  status = { alive: true, connected: true, source: "stream", mirror: "off" };
  render();
  await flush();
  render();
  click("aria-label", "Choose camera source");
  render();
  click("children", "Browser camera");
  await flush();
  render();
  hostActions.length = 0;
  click("aria-label", "Choose camera source");
  await flush();
  render();
  click("children", "Studio Display Camera");
  for (let i = 0; i < 4; i++) {
    await flush();
    render();
  }
  expect(hostActions.filter((action) => action !== "camera.listWebcams")).toEqual([
    "session.pause",
    "camera.switch",
    "session.stop",
  ]);
  expect(heldCamera).toBeNull();
});

test("closing the panel while switching away from the browser camera stops it", async () => {
  openCamera = async () => ({
    label: "Test camera",
    start() {},
    pause() {
      hostActions.push("session.pause");
    },
    stop() {
      hostActions.push("session.stop");
    },
  });
  status = { alive: true, connected: true, source: "stream", mirror: "off" };
  render();
  await flush();
  render();
  click("aria-label", "Choose camera source");
  render();
  click("children", "Browser camera");
  await flush();
  render();
  let finishSwitch = () => {};
  switchGate = new Promise((resolve) => {
    finishSwitch = resolve;
  });
  hostActions.length = 0;
  click("aria-label", "Choose camera source");
  await flush();
  render();
  click("children", "Studio Display Camera");
  for (let i = 0; i < 4; i++) {
    await flush();
    render();
  }
  expect(hostActions).toContain("session.pause");
  expect(hostActions).not.toContain("session.stop");

  for (const cleanup of cleanups.splice(0)) cleanup();
  finishSwitch();
  await flush();
  expect(hostActions).toContain("session.stop");
  expect(heldCamera).toBeNull();
});

test("a failed switch away from the browser camera reconnects it", async () => {
  const switches = await failSwitchAwayFromBrowser({
    alive: true,
    connected: false,
    source: "none",
    mirror: "off",
  });
  expect(switches).toEqual(["stream", "webcam", "stream"]);
  expect(heldCamera).not.toBeNull();
  expect(findProps(tree, "webcamName", "Test camera")).toBeDefined();
});

test("a switch the host rejects before the helper resumes the browser stream", async () => {
  const events: string[] = [];
  openCamera = async () => ({
    label: "Test camera",
    start() {},
    pause() {
      events.push("pause");
    },
    resume() {
      events.push("resume");
    },
    stop() {
      events.push("stop");
    },
  });
  failureStderr = "Unsupported media type: logo.svg";
  const switches = await failSwitchAwayFromBrowser({
    alive: true,
    connected: true,
    source: "stream",
    mirror: "off",
  });
  expect(switches).toEqual(["stream", "webcam"]);
  expect(events).toEqual(["pause", "resume"]);
  expect(frameStops).toEqual([]);
  expect(heldCamera).not.toBeNull();
  expect(findProps(tree, "webcamName", "Test camera")).toBeDefined();
  expect(JSON.stringify(tree)).toContain("Unsupported media type: logo.svg");

  // The panel keeps the browser camera, so a later poll does not switch again.
  poll?.();
  await flush();
  render();
  expect(hostActions.filter((action) => action === "camera.switch")).toHaveLength(2);
});

// Status reads that fail between retries need real time, because the retry waits on a timer.
async function settleRetries() {
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    await flush();
    render();
  }
}

test("a failed switch retries a failed status read before it stops the browser stream", async () => {
  const events: string[] = [];
  openCamera = async () => ({
    label: "Test camera",
    start() {},
    pause() {
      events.push("pause");
    },
    resume() {
      events.push("resume");
    },
    stop() {
      events.push("stop");
    },
  });
  const switches = await failSwitchAwayFromBrowser(
    { alive: true, connected: true, source: "stream", mirror: "off" },
    1,
    [null],
  );
  await settleRetries();
  expect(switches).toEqual(["stream", "webcam"]);
  expect(events).toEqual(["pause", "resume"]);
  expect(frameStops).toEqual([]);
  expect(heldCamera).not.toBeNull();
  expect(findProps(tree, "webcamName", "Test camera")).toBeDefined();
});

test("a failed switch retries a status reply that has an error and no source", async () => {
  const events: string[] = [];
  openCamera = async () => ({
    label: "Test camera",
    start() {},
    pause() {
      events.push("pause");
    },
    resume() {
      events.push("resume");
    },
    stop() {
      events.push("stop");
    },
  });
  // A helper timeout comes back from /camera/status as HTTP 200 with an error and no source.
  const switches = await failSwitchAwayFromBrowser(
    { alive: true, connected: true, source: "stream", mirror: "off" },
    1,
    [{ alive: true, error: "helper timeout" }],
  );
  await settleRetries();
  expect(switches).toEqual(["stream", "webcam"]);
  expect(events).toEqual(["pause", "resume"]);
  expect(frameStops).toEqual([]);
  expect(heldCamera).not.toBeNull();
});

test("a failed switch stops the browser stream when every status read fails", async () => {
  const events: string[] = [];
  openCamera = async () => ({
    label: "Test camera",
    start() {},
    pause() {
      events.push("pause");
    },
    resume() {
      events.push("resume");
    },
    stop() {
      events.push("stop");
    },
  });
  const switches = await failSwitchAwayFromBrowser(null);
  const readsBefore = statusReads;
  await settleRetries();
  expect(switches).toEqual(["stream", "webcam"]);
  expect(events).toEqual(["pause", "stop"]);
  expect(heldCamera).toBeNull();
  // The panel reads the status more than once before it gives up on the stream.
  expect(statusReads).toBeGreaterThan(readsBefore);
});

test("a failed switch leaves a source restored by the helper alone", async () => {
  const switches = await failSwitchAwayFromBrowser({
    alive: true,
    connected: true,
    source: "placeholder",
    mirror: "off",
  });
  expect(switches).toEqual(["stream", "webcam"]);
  expect(heldCamera).toBeNull();
});

test("a failed switch whose readback fails still shows the helper's source on the next poll", async () => {
  status = { alive: true, connected: true, source: "image", arg: "/tmp/face.png", mirror: "off" };
  render();
  await flush();
  render();
  expect(findProps(tree, "fileName", "face.png")).toBeDefined();

  failingActions.push("camera.switch");
  click("aria-label", "Choose camera source");
  await flush();
  render();
  status = null;
  click("children", "Studio Display Camera");
  for (let i = 0; i < 4; i++) {
    await flush();
    render();
  }
  expect(findProps(tree, "fileName", "face.png")).toBeUndefined();

  status = { alive: true, connected: true, source: "image", arg: "/tmp/face.png", mirror: "off" };
  poll?.();
  await flush();
  render();
  expect(findProps(tree, "fileName", "face.png")).toBeDefined();
});

test("a source set by another session updates an active image panel", async () => {
  status = { alive: true, connected: true, source: "image", arg: "/tmp/face.png", mirror: "off" };
  render();
  await flush();
  render();
  expect(findProps(tree, "fileName", "face.png")).toBeDefined();

  status = { alive: true, connected: true, source: "webcam", arg: "cam-2", mirror: "off" };
  poll?.();
  await flush();
  render();
  expect(findProps(tree, "mode", "webcam")).toBeDefined();
  expect(findProps(tree, "webcamName", "cam-2")).toBeDefined();
  expect(hostActions).not.toContain("camera.switch");
});

test("a source set by another session replaces this tab's browser camera in the panel", async () => {
  status = { alive: true, connected: true, source: "stream", mirror: "off" };
  render();
  await flush();
  render();
  click("aria-label", "Choose camera source");
  render();
  click("children", "Browser camera");
  await flush();
  render();
  expect(heldCamera).not.toBeNull();

  status = { alive: true, connected: true, source: "image", arg: "/tmp/face.png", mirror: "off" };
  poll?.();
  await flush();
  render();
  expect(heldCamera).toBeNull();
  expect(findProps(tree, "fileName", "face.png")).toBeDefined();
});

test("listing webcams does not move the helper's default camera", async () => {
  status = { alive: true, connected: true, source: "webcam", mirror: "off" };
  render();
  await flush();
  render();
  click("aria-label", "Choose camera source");
  await flush();
  render();
  await flush();
  render();
  expect(hostActions).toContain("camera.listWebcams");
  expect(hostActions).not.toContain("camera.switch");
});

test("picking Browser camera in a frame that blocks it asks the embedding page and opens nothing", async () => {
  frameBlocked = true;
  let opened = 0;
  openCamera = async () => {
    opened++;
    return defaultOpenCamera();
  };
  status = { alive: false };
  render();
  await flush();
  render();
  click("aria-label", "Choose camera source");
  await flush();
  render();
  (findProps(tree, "data-camera-browser-source", true)!.onClick as () => void)();
  await flush();
  render();
  await flush();
  expect(frameRequests).toEqual(["camera"]);
  expect(opened).toBe(0);
  expect(
    hostActions.filter((action) => action.startsWith("camera.") && action !== "camera.listWebcams"),
  ).toEqual([]);
  expect(findProps(tree, "message", "frame blocked")).toBeDefined();
});

test("the first status reply keeps an error the user caused while it was pending", async () => {
  frameBlocked = true;
  status = { alive: true, connected: true, source: "webcam", arg: "cam-1", mirror: "off" };
  const answered = globals.fetch as () => Promise<Response>;
  let answer = () => {};
  globals.fetch = () =>
    new Promise<Response>((resolve) => {
      answer = () => resolve(answered());
    });
  try {
    render();
    click("aria-label", "Choose camera source");
    await flush();
    render();
    (findProps(tree, "data-camera-browser-source", true)!.onClick as () => void)();
    await flush();
    render();
    expect(findProps(tree, "message", "frame blocked")).toBeDefined();

    answer();
    await flush();
    render();
    expect(findProps(tree, "mode", "webcam")).toBeDefined();
    expect(findProps(tree, "message", "frame blocked")).toBeDefined();
  } finally {
    globals.fetch = answered;
  }
});

async function connectBrowserFeed() {
  status = { alive: true, connected: true, source: "stream", mirror: "off" };
  render();
  await flush();
  render();
  click("aria-label", "Choose camera source");
  render();
  click("children", "Browser camera");
  await flush();
  render();
  expect(heldCamera).not.toBeNull();
  expect(findProps(tree, "webcamName", "Test camera")).toBeDefined();
}

test("a browser feed failure while the panel is open shows it and closes this tab's stream", async () => {
  await connectBrowserFeed();
  reportBrowserCameraFailure("DEVICE-A", heldCamera!.abort, "The camera stopped.");
  await flush();
  render();
  expect(findProps(tree, "message", "The camera stopped.")).toBeDefined();
  expect(pill("disconnected")).toBeDefined();
  expect(findProps(tree, "aria-label", "Enable")).toBeDefined();
  expect(findProps(tree, "aria-label", "Choose camera source")?.disabled).toBe(false);
  expect(stops).toBe(1);
  expect(heldCamera).toBeNull();
  expect(frameStops).toEqual(["DEVICE-A"]);
});

test("a browser feed failure before this tab owned the helper leaves the helper's stream alone", async () => {
  let options: OpenOptions | undefined;
  let complete!: (session: TestSession) => void;
  openCamera = (opened) => {
    options = opened;
    return new Promise((resolve) => {
      complete = resolve;
    });
  };
  status = { alive: false };
  render();
  await flush();
  render();
  click("aria-label", "Choose camera source");
  render();
  click("children", "Browser camera");
  render();
  click("aria-label", "Enable");
  await flush();
  render();
  expect(options).toBeDefined();
  options!.onError("The camera is busy.");
  await flush();
  render();
  expect(findProps(tree, "message", "The camera is busy.")).toBeDefined();
  expect(pill("disconnected")).toBeDefined();
  expect(findProps(tree, "aria-label", "Enable")).toBeDefined();
  expect(findProps(tree, "aria-label", "Choose camera source")?.disabled).toBe(false);
  expect(options!.signal.aborted).toBe(true);
  expect(frameStops).toEqual([]);
  complete(await defaultOpenCamera());
  await flush();
  expect(stops).toBe(1);
  expect(hostActions).not.toContain("camera.inject");
});

for (const [name, target] of [
  ["another device", () => ({ udid: "DEVICE-B", abort: heldCamera!.abort })],
  ["another feed", () => ({ udid: "DEVICE-A", abort: new AbortController() })],
] as const) {
  test(`a browser feed failure for ${name} does not change this panel`, async () => {
    await connectBrowserFeed();
    const { udid, abort } = target();
    reportBrowserCameraFailure(udid, abort, "The camera stopped.");
    await flush();
    render();
    expect(findProps(tree, "message", "The camera stopped.")).toBeUndefined();
    expect(pill("disconnected")).toBeUndefined();
    expect(findProps(tree, "aria-label", "Disable")).toBeDefined();
    expect(findProps(tree, "webcamName", "Test camera")).toBeDefined();
    expect(stops).toBe(0);
    expect(frameStops).toEqual([]);
  });
}

const NOT_SENDING = "This tab is not sending camera frames. Pick Browser camera to connect it.";

test("a browser stream that another tab starts is shown with a warning that this tab sends nothing", async () => {
  status = { alive: true, connected: true, source: "image", arg: "/tmp/face.png", mirror: "off" };
  render();
  await flush();
  render();
  expect(findProps(tree, "message", NOT_SENDING)).toBeUndefined();

  status = { alive: true, connected: true, source: "stream", mirror: "off" };
  poll?.();
  await flush();
  render();
  expect(findProps(tree, "mode", "browser")).toBeDefined();
  expect(findProps(tree, "message", NOT_SENDING)).toBeDefined();
  expect(hostActions).not.toContain("camera.switch");
});

test("a browser stream restored on first status is shown with a warning that this tab sends nothing", async () => {
  status = { alive: true, connected: true, source: "stream", mirror: "off" };
  render();
  await flush();
  render();
  expect(findProps(tree, "mode", "browser")).toBeDefined();
  expect(findProps(tree, "message", NOT_SENDING)).toBeDefined();
});

const noSource = { alive: true, connected: false, source: "none", mirror: "off" };

test("a failed reconnect after a failed switch away stops the browser camera", async () => {
  const switches = await failSwitchAwayFromBrowser(noSource, 2);
  expect(switches).toEqual(["stream", "webcam", "stream"]);
  // The paused feed and the reconnect's feed are both closed.
  expect(stops).toBe(2);
  expect(heldCamera).toBeNull();
  expect(findProps(tree, "webcamName", "Test camera")).toBeUndefined();
  expect(findProps(tree, "aria-label", "Choose camera source")?.disabled).toBe(false);
});

test("a reconnect that cannot reopen the camera leaves nothing held and the panel idle", async () => {
  let opens = 0;
  openCamera = async () => {
    if (++opens > 1) throw new Error("The camera is busy.");
    return defaultOpenCamera();
  };
  const switches = await failSwitchAwayFromBrowser(noSource);
  expect(opens).toBe(2);
  expect(switches).toEqual(["stream", "webcam"]);
  expect(stops).toBe(1);
  expect(heldCamera).toBeNull();
  expect(findProps(tree, "webcamName", "Test camera")).toBeUndefined();
  expect(findProps(tree, "aria-label", "Choose camera source")?.disabled).toBe(false);
});

function findHandler(node: unknown, key: string): Record<string, unknown> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findHandler(child, key);
      if (found) return found;
    }
  }
  if (node && typeof node === "object" && "props" in node) {
    const props = node.props as Record<string, unknown>;
    if (typeof props[key] === "function") return props;
    return findHandler(props.children, key);
  }
}

async function pendingBrowserPermission() {
  let complete!: (session: TestSession) => void;
  openCamera = () =>
    new Promise((resolve) => {
      complete = resolve;
    });
  status = { alive: false };
  render();
  await flush();
  render();
  click("aria-label", "Choose camera source");
  render();
  click("children", "Browser camera");
  render();
  click("aria-label", "Enable");
  await flush();
  render();
  expect(findProps(tree, "aria-label", "Cancel")).toBeDefined();
  return (session: TestSession) => complete(session);
}

const clearSource = () =>
  (findProps(tree, "aria-label", "Clear source")!.onClick as (event: unknown) => void)({
    stopPropagation() {},
  });

test("dropping a file while the browser camera prompt is open cancels the request", async () => {
  const complete = await pendingBrowserPermission();
  const file = new File([new Uint8Array([1])], "face.png", { type: "image/png" });
  await (findHandler(tree, "onDrop")!.onDrop as (event: unknown) => Promise<void>)({
    preventDefault() {},
    stopPropagation() {},
    dataTransfer: { files: [file] },
  });
  await flush();
  render();
  expect(findProps(tree, "fileName", "face.png")).toBeDefined();
  expect(findProps(tree, "aria-label", "Choose camera source")?.disabled).toBe(false);
  expect(findProps(tree, "children", "Enable")).toBeDefined();

  complete(await defaultOpenCamera());
  await flush();
  render();
  expect(stops).toBe(1);
  expect(heldCamera).toBeNull();
  expect(hostActions).not.toContain("camera.inject");
  expect(frameStops).toEqual([]);
});

test("clearing the source while the browser camera prompt is open cancels the request", async () => {
  const complete = await pendingBrowserPermission();
  clearSource();
  await flush();
  render();
  expect(findProps(tree, "mode", "placeholder")).toBeDefined();
  expect(findProps(tree, "aria-label", "Choose camera source")?.disabled).toBe(false);
  expect(findProps(tree, "aria-label", "Enable")).toBeDefined();

  complete(await defaultOpenCamera());
  await flush();
  render();
  expect(stops).toBe(1);
  expect(heldCamera).toBeNull();
  expect(hostActions).not.toContain("camera.inject");
  expect(frameStops).toEqual([]);
});

test("clearing the source while the browser camera is enabling stops its stream after the enable", async () => {
  let finishInject = () => {};
  actionGates.set(
    "camera.inject",
    new Promise((resolve) => {
      finishInject = resolve;
    }),
  );
  status = { alive: false };
  render();
  await flush();
  render();
  click("aria-label", "Choose camera source");
  render();
  click("children", "Browser camera");
  render();
  click("aria-label", "Enable");
  await flush();
  render();
  expect(hostActions).toContain("camera.inject");
  expect(findProps(tree, "aria-label", "Cancel")).toBeDefined();

  clearSource();
  await flush();
  render();
  expect(stops).toBe(1);
  expect(findProps(tree, "aria-label", "Choose camera source")?.disabled).toBe(false);
  expect(frameStops).toEqual([]);

  finishInject();
  await flush();
  render();
  expect(frameStops).toEqual(["DEVICE-A"]);
  expect(heldCamera).toBeNull();
});

test("picking Browser camera in a browser with no camera API explains why and opens nothing", async () => {
  cameraSupported = false;
  let opened = 0;
  openCamera = async () => {
    opened++;
    return defaultOpenCamera();
  };
  status = { alive: false };
  render();
  await flush();
  render();
  click("aria-label", "Choose camera source");
  await flush();
  render();
  (findProps(tree, "data-camera-browser-source", true)!.onClick as () => void)();
  await flush();
  render();
  await flush();
  expect(findProps(tree, "message", "unsupported")).toBeDefined();
  expect(findProps(tree, "mode", "browser")).toBeUndefined();
  expect(opened).toBe(0);
  expect(frameRequests).toEqual([]);
  expect(
    hostActions.filter((action) => action.startsWith("camera.") && action !== "camera.listWebcams"),
  ).toEqual([]);
});

async function showImageSource() {
  status = { alive: true, connected: true, source: "image", arg: "/tmp/face.png", mirror: "off" };
  render();
  await flush();
  render();
  expect(findProps(tree, "aria-label", "Disable")).toBeDefined();
}
const pressMirror = () => click("aria-label", "Mirror: off — tap to toggle");

for (const [control, action, press, fallback] of [
  [
    "disable",
    "camera.stopWebcam",
    () => click("aria-label", "Disable"),
    "Could not disable camera (1)",
  ],
  ["mirror", "camera.mirror", pressMirror, "Could not change mirror (1)"],
] as const) {
  test(`a ${control} that the host refuses shows its stderr`, async () => {
    await showImageSource();
    failingActions.push(action);
    press();
    await flush();
    render();
    expect(findProps(tree, "message", "the webcam is busy")).toBeDefined();
    expect(findProps(tree, "aria-label", "Disable")).toBeDefined();
    expect(findProps(tree, "aria-label", "Choose camera source")?.disabled).toBe(false);
  });

  test(`a ${control} that the host refuses without stderr shows the exit code`, async () => {
    await showImageSource();
    failureStderr = "  ";
    failingActions.push(action);
    press();
    await flush();
    render();
    expect(findProps(tree, "message", fallback)).toBeDefined();
  });

  test(`a ${control} that throws shows the error`, async () => {
    await showImageSource();
    throwingActions.push(action);
    press();
    await flush();
    render();
    expect(findProps(tree, "message", "the host action failed")).toBeDefined();
    expect(findProps(tree, "aria-label", "Choose camera source")?.disabled).toBe(false);
  });
}

function gate(action: string) {
  let open = () => {};
  actionGates.set(
    action,
    new Promise((resolve) => {
      open = resolve;
    }),
  );
  return () => open();
}

const failWith = (how: "refuses" | "throws", action: string) =>
  (how === "refuses" ? failingActions : throwingActions).push(action);
const failureMessage = (how: "refuses" | "throws") =>
  how === "refuses" ? "the webcam is busy" : "the host action failed";

for (const how of ["refuses", "throws"] as const) {
  test(`a mirror change that ${how} after Disable started keeps Disable's busy state and error`, async () => {
    await showImageSource();
    const finishMirror = gate("camera.mirror");
    const finishDisable = gate("camera.stopWebcam");
    failWith(how, "camera.mirror");
    pressMirror();
    await flush();
    render();
    click("aria-label", "Disable");
    await flush();
    render();

    finishMirror();
    await flush();
    render();
    expect(findProps(tree, "message", failureMessage(how))).toBeUndefined();
    expect(findProps(tree, "children", "Disabling…")).toBeDefined();
    // While Disable is pending, the poll must not overwrite the panel.
    status = { alive: false };
    poll?.();
    await flush();
    render();
    expect(findProps(tree, "aria-label", "Disable")).toBeDefined();

    finishDisable();
    await flush();
    render();
    expect(findProps(tree, "aria-label", "Enable")).toBeDefined();
    expect(findProps(tree, "aria-label", "Choose camera source")?.disabled).toBe(false);
    expect(findProps(tree, "message", failureMessage(how))).toBeUndefined();
  });

  test(`a Disable that ${how} after a source switch started keeps the switch's busy state and error`, async () => {
    await showImageSource();
    const finishDisable = gate("camera.stopWebcam");
    const finishSwitch = gate("camera.switch");
    failWith(how, "camera.stopWebcam");
    click("aria-label", "Disable");
    await flush();
    render();
    // Clear source stays clickable while Disable runs; the running feed then switches to the placeholder.
    clearSource();
    render();
    await flush();
    render();
    expect(hostActions).toContain("camera.stopWebcam");

    finishDisable();
    await flush();
    render();
    expect(findProps(tree, "message", failureMessage(how))).toBeUndefined();
    expect(findProps(tree, "aria-label", "Choose camera source")?.disabled).toBe(true);
    status = { alive: false };
    poll?.();
    await flush();
    render();
    expect(findProps(tree, "aria-label", "Disable")).toBeDefined();

    finishSwitch();
    await flush();
    render();
    expect(hostActions.filter((action) => action === "camera.switch")).toEqual(["camera.switch"]);
    expect(hostActionParams.at(-1)?.source).toBe("placeholder");
    expect(findProps(tree, "aria-label", "Choose camera source")?.disabled).toBe(false);
    expect(findProps(tree, "message", failureMessage(how))).toBeUndefined();
  });
}

test("a mirror change that succeeds after Disable started does not change the mirror", async () => {
  await showImageSource();
  const finishMirror = gate("camera.mirror");
  const finishDisable = gate("camera.stopWebcam");
  pressMirror();
  await flush();
  render();
  click("aria-label", "Disable");
  await flush();
  render();

  finishMirror();
  await flush();
  render();
  expect(findProps(tree, "aria-label", "Mirror: off — tap to toggle")).toBeDefined();
  expect(findProps(tree, "aria-label", "Mirror: on — tap to toggle")).toBeUndefined();
  expect(findProps(tree, "children", "Disabling…")).toBeDefined();

  finishDisable();
  await flush();
  render();
  expect(findProps(tree, "aria-label", "Enable")).toBeDefined();
  expect(findProps(tree, "aria-label", "Mirror: off — tap to toggle")).toBeDefined();
});

test("a Disable that succeeds after a source switch started leaves the camera enabled", async () => {
  await showImageSource();
  const finishDisable = gate("camera.stopWebcam");
  const finishSwitch = gate("camera.switch");
  click("aria-label", "Disable");
  await flush();
  render();
  clearSource();
  render();
  await flush();
  render();

  finishDisable();
  await flush();
  render();
  expect(findProps(tree, "aria-label", "Enable")).toBeUndefined();
  expect(findProps(tree, "aria-label", "Disable")).toBeDefined();
  expect(findProps(tree, "aria-label", "Choose camera source")?.disabled).toBe(true);

  finishSwitch();
  await flush();
  render();
  expect(hostActionParams.at(-1)?.source).toBe("placeholder");
  expect(findProps(tree, "aria-label", "Disable")).toBeDefined();
  expect(findProps(tree, "aria-label", "Choose camera source")?.disabled).toBe(false);
});

test("re-enabling a CLI camera file whose sanitized arg is display-only prompts for a drop instead of sending a bare filename", async () => {
  status = { alive: true, connected: true, source: "image", arg: "sample.png" };
  render();
  await flush();
  render();

  click("aria-label", "Disable");
  await flush();
  render();
  expect(hostActions).toEqual(["camera.stopWebcam"]);

  click("aria-label", "Enable");
  await flush();
  render();
  expect(hostActions).toEqual(["camera.stopWebcam"]);
  expect(JSON.stringify(tree)).toContain(
    "This media file was enabled from the CLI. Re-enable it from the CLI or drop a media file here.",
  );
});

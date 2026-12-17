import { afterEach, expect, mock, test } from "bun:test";
import * as React from "react";

// Drives MicTool with a minimal hook runtime, as camera-poll.child.ts drives CameraTool.
type Effect = { deps: readonly unknown[]; cleanup?: () => void };
const slots: unknown[] = [];
let slot = 0;
let pendingEffects: (() => void)[] = [];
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

const UDID = "AABBCCDD-2222-3333-4444-555555555555";
type Call = { action: string; params: Record<string, unknown> };
const calls: Call[] = [];
const failingActions: string[] = [];
let failureStderr = "could not open audio file";
const actionGates = new Map<string, Promise<void>>();
const actionStdouts = new Map<string, string>();
const audioStops: string[] = [];
// Each thing that the tool sent on the socket, in the order of the sends.
const wire: string[] = [];
// The time limit of each command, as the tool asked for it. `expireLimit` ends one.
const limits: { ms: number; controller: AbortController }[] = [];
AbortSignal.timeout = (ms: number) => {
  const controller = new AbortController();
  limits.push({ ms, controller });
  return controller.signal;
};
function expireLimit(index = limits.length - 1) {
  limits[index]!.controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
}
let socketResets = 0;
// While set, the page waits for its socket to open, as `openExecSocket` does before a send.
let socketOpen: Promise<void> | null = null;
// What the listeners of a closed connection do when the page ends its socket.
let onSocketReset: (() => void) | null = null;
mock.module("../../socket/client-control", () => ({
  runHostAction: async (
    action: string,
    params: Record<string, unknown> = {},
    opts?: { signal?: AbortSignal; beforeSend?: () => void },
  ) => {
    await socketOpen;
    // As the socket does: a request whose limit ended during the wait is not sent. The hook runs
    // in the task of the send, and a throw sends nothing.
    opts?.signal?.throwIfAborted();
    opts?.beforeSend?.();
    calls.push({ action, params });
    wire.push(action);
    const gate = actionGates.get(action);
    const signal = opts?.signal;
    // As the socket does: a request that has no reply at its limit ends with the signal's reason.
    await (gate &&
      Promise.race([
        gate,
        new Promise<never>((_, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
      ]));
    if (failingActions[0] === action) {
      failingActions.shift();
      return { exitCode: 1, stdout: "", stderr: failureStderr };
    }
    return { exitCode: 0, stdout: actionStdouts.get(action) ?? "", stderr: "" };
  },
  stopMicAudio(udid: string) {
    audioStops.push(udid);
    wire.push("stop of the audio");
  },
  resetExecSocket() {
    socketResets++;
    wire.push("socket reset");
    onSocketReset?.();
  },
}));

type FailureReason = "disconnected" | "claim-ended" | "track-ended";
type OpenOptions = {
  udid: string;
  signal: AbortSignal;
  onError: (message: string, reason: FailureReason) => void;
};
type TestSession = {
  label: string;
  start(): void;
  stop(): void;
};
const sessionLog: string[] = [];
const defaultOpenMic = async (_options: OpenOptions): Promise<TestSession> => ({
  label: "Test microphone",
  start() {
    sessionLog.push("start");
  },
  stop() {
    sessionLog.push("stop");
  },
});
let openMic = defaultOpenMic;
let opens: OpenOptions[] = [];
type HeldMic = { udid: string; session: TestSession; abort: AbortController };
let heldMic: HeldMic | null = null;
let micSupported = true;
let failedMicMessage: string | null = null;
type FailureListener = (
  udid: string,
  abort: AbortController,
  message: string,
  reason: FailureReason,
) => void;
const failureListeners = new Set<FailureListener>();
// The page's queue of microphone commands, as `queueMicCommand` in browser-mic.ts keeps it. It
// outlives the tool: a test unmounts and mounts the tool, and the queue stays.
let micCommands: Promise<unknown> = Promise.resolve();
mock.module("../../client/utils/browser-mic", () => ({
  queueMicCommand: <T>(_udid: string, send: () => T | Promise<T>) => {
    const command = micCommands.then(send);
    micCommands = command.then(
      () => {},
      () => {},
    );
    return command;
  },
  BROWSER_MIC_FRAME_BLOCKED: "frame blocked",
  BROWSER_MIC_UNSUPPORTED: "unsupported",
  browserMicSupported: () => micSupported,
  browserMicErrorMessage: (error: unknown) =>
    error instanceof Error ? error.message : String(error),
  takeBrowserMicFailure: (_udid: string) => {
    const message = failedMicMessage;
    failedMicMessage = null;
    return message;
  },
  startBrowserMic: (options: OpenOptions) => {
    opens.push(options);
    return openMic(options);
  },
  heldBrowserMic: (udid: string) => (heldMic && heldMic.udid === udid ? heldMic : null),
  holdBrowserMic: (value: HeldMic) => {
    heldMic = value;
  },
  releaseBrowserMic: (udid: string) => {
    if (heldMic && heldMic.udid === udid) heldMic = null;
  },
  stopBrowserMicExcept: (udid: string) => {
    if (heldMic && heldMic.udid !== udid) {
      heldMic.session.stop();
      heldMic = null;
    }
  },
  reportBrowserMicFailure: (
    udid: string,
    abort: AbortController,
    message: string,
    reason: FailureReason,
  ) => {
    if (heldMic && heldMic.abort === abort) {
      heldMic = null;
      if (failureListeners.size === 0) failedMicMessage = message;
    }
    for (const listener of Array.from(failureListeners)) listener(udid, abort, message, reason);
  },
  onBrowserMicFailure: (listener: FailureListener) => {
    failureListeners.add(listener);
    return () => {
      failureListeners.delete(listener);
    };
  },
}));
const uploads: { name: string; prefix: string; ext: string }[] = [];
const defaultUpload = async (file: File, prefix: string, ext: string) => {
  uploads.push({ name: file.name, prefix, ext });
  return `/tmp/${file.name}`;
};
let uploadImpl = defaultUpload;
mock.module("../../client/utils/drop", () => ({
  uploadFileToTmp: (file: File, prefix: string, ext: string) => uploadImpl(file, prefix, ext),
}));
let frameBlocked = false;
const frameRequests: string[] = [];
mock.module("../../client/utils/frame-permission", () => ({
  framePolicyBlocks: () => frameBlocked,
  requestFramePermission: (permission: string) => {
    frameRequests.push(permission);
  },
}));

let status: unknown = null;
const statusQueue: unknown[] = [];
let poll: (() => void) | undefined;
let pagehide: (() => void) | undefined;
const fetched: string[] = [];
const globals = globalThis as Record<string, unknown>;
globals.window = {
  __SIM_PREVIEW__: { micStatusEndpoint: "/mic-status" },
  addEventListener(name: string, callback: () => void) {
    if (name === "pagehide") pagehide = callback;
  },
  removeEventListener() {},
};
globals.document = { visibilityState: "visible", addEventListener() {}, removeEventListener() {} };
globals.fetch = async (input: string) => {
  fetched.push(input);
  const next = statusQueue.length > 0 ? statusQueue.shift() : status;
  return next === null ? new Response("unavailable", { status: 503 }) : Response.json(next);
};
globals.setInterval = (callback: () => void) => {
  poll = callback;
  return 1;
};
globals.clearInterval = () => {
  poll = undefined;
};
const { MicTool } = await import("../../client/components/mic-tool");
const { reportBrowserMicFailure } = await import("../../client/utils/browser-mic");
const { MIC_COMMAND_TIMED_OUT, MIC_COMMAND_TIMEOUT_MS } = await import("../../client/utils/mic");

type Props = Record<string, unknown>;
let tree: unknown;
function render() {
  slot = 0;
  pendingEffects = [];
  tree = MicTool({ udid: UDID });
  for (const effect of pendingEffects) effect();
}
function findAll(node: unknown, match: (props: Props) => boolean, found: Props[] = []): Props[] {
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, match, found);
  } else if (node && typeof node === "object" && "props" in node) {
    const props = node.props as Props;
    if (match(props)) found.push(props);
    findAll(props.children, match, found);
    findAll(props.summary, match, found);
  }
  return found;
}
const find = (key: string, value: unknown) => findAll(tree, (props) => props[key] === value)[0];
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
// A state change shows on the next render, and an effect it triggers can change state again.
async function settle() {
  for (let i = 0; i < 4; i++) {
    render();
    await flush();
  }
  render();
}
async function click(key: string, value: string) {
  render();
  const props = find(key, value);
  expect(props).toBeDefined();
  expect(props!.disabled).not.toBe(true);
  (props!.onClick as (event: unknown) => void)({ stopPropagation() {}, target: {} });
  await settle();
}
async function pollStatus(next: unknown) {
  status = next;
  poll?.();
  await settle();
}
async function mount(initial: unknown) {
  status = initial;
  await settle();
}
async function pickFile(name: string, type = "audio/wav") {
  const input = find("type", "file");
  expect(input).toBeDefined();
  const file = new File([new Uint8Array([1, 2, 3])], name, { type });
  await (input!.onChange as (event: unknown) => Promise<void>)({
    currentTarget: { files: [file], value: name },
  });
  await settle();
}
const pickBrowser = async () => {
  await click("aria-label", "Choose microphone source");
  await click("children", "Browser microphone");
};
const pill = () => findAll(tree, (props) => typeof props.state === "string")[0]?.state;
const preview = () => findAll(tree, (props) => "micName" in props)[0];
const banners = (kind: string) =>
  findAll(tree, (props) => props.kind === kind && typeof props.message === "string").map(
    (props) => props.message,
  );
const primary = () =>
  findAll(tree, (props) => ["Enable", "Disable", "Cancel"].includes(props["aria-label"] as string))
    .map((props) => props["aria-label"])
    .join(",");
const loopButton = () =>
  findAll(
    tree,
    (props) => typeof props["aria-label"] === "string" && props["aria-label"].startsWith("Loop:"),
  )[0]!;

const IDLE = {
  alive: true,
  source: "silence",
  playbackState: "idle",
  connected: false,
  loop: false,
};
const ARMED = {
  alive: true,
  source: "file",
  playbackState: "armed",
  arg: "/tmp/speech.wav",
  connected: false,
  loop: false,
};
const PLAYING = {
  alive: true,
  source: "file",
  playbackState: "playing",
  arg: "/tmp/speech.wav",
  connected: true,
};
const playButton = () => findAll(tree, (props) => "data-mic-play-button" in props)[0];
const HOOK_ERROR =
  "Microphone HAL hooks could not bind all CoreAudio symbols on this simulator runtime.";

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  // Unmounting can queue stopMicAudio behind pending commands; let it land in this test.
  await flush();
  slots.length = 0;
  status = null;
  statusQueue.length = 0;
  calls.length = 0;
  failingActions.length = 0;
  failureStderr = "could not open audio file";
  actionGates.clear();
  socketOpen = null;
  actionStdouts.clear();
  audioStops.length = 0;
  wire.length = 0;
  limits.length = 0;
  socketResets = 0;
  onSocketReset = null;
  micCommands = Promise.resolve();
  sessionLog.length = 0;
  opens = [];
  openMic = defaultOpenMic;
  heldMic = null;
  micSupported = true;
  failedMicMessage = null;
  failureListeners.clear();
  uploads.length = 0;
  uploadImpl = defaultUpload;
  frameBlocked = false;
  frameRequests.length = 0;
  fetched.length = 0;
});

test("the session-start helper on silence shows Ready and Enable, with no error", async () => {
  await mount(IDLE);
  expect(fetched[0]).toBe("/mic-status");
  expect(pill()).toBe("ready");
  expect(primary()).toBe("Enable");
  expect(preview()?.mode).toBe("silence");
  expect(banners("error")).toEqual([]);
  expect(banners("warning")).toEqual([]);
  expect(calls).toEqual([]);
});

test("a hook failure shows the Error pill and its reason, and clears when the hooks recover", async () => {
  await mount({ ...IDLE, hookHealthError: HOOK_ERROR });
  expect(pill()).toBe("error");
  expect(banners("error")).toEqual([HOOK_ERROR]);
  await pollStatus(IDLE);
  expect(pill()).toBe("ready");
  expect(banners("error")).toEqual([]);
});

test("the source menu offers an audio file and the browser microphone, and nothing else", async () => {
  await mount(IDLE);
  await click("aria-label", "Choose microphone source");
  const items = findAll(tree, (props) => props.role === "menuitem");
  expect(items.map((props) => props.children)).toEqual(["Browse audio…", "Browser microphone"]);
  expect(items[1]!["data-mic-browser-source"]).toBeDefined();
  expect(calls).toEqual([]);
});

test("Enable with no source asks for one and sends nothing", async () => {
  await mount(IDLE);
  await click("aria-label", "Enable");
  expect(calls).toEqual([]);
  expect(primary()).toBe("Enable");
  expect(banners("warning")).toEqual([
    "Choose an audio file or Browser microphone, then click Enable.",
  ]);
  expect(find("role", "menu")).toBeDefined();
});

test("a picked file is staged as a mic source and Enable arms it with loop off by default", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  expect(uploads).toEqual([{ name: "speech.wav", prefix: "serve-sim-micsrc", ext: "wav" }]);
  expect(preview()).toMatchObject({ mode: "file", fileName: "speech.wav" });
  expect(playButton()).toBeUndefined();
  expect(calls).toEqual([]);
  await click("aria-label", "Enable");
  expect(calls).toEqual([
    {
      action: "mic.enable",
      params: { source: "file", target: "/tmp/speech.wav", loop: false, udid: UDID },
    },
  ]);
  expect(primary()).toBe("Disable");
  expect(pill()).toBe("armed");
  expect(playButton()?.["aria-label"]).toBe("Play now");
});

test("a file the user picked but did not enable survives status polls", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await pollStatus(IDLE);
  await pollStatus(IDLE);
  expect(preview()).toMatchObject({ mode: "file", fileName: "speech.wav" });
  expect(primary()).toBe("Enable");
  expect(calls).toEqual([]);
});

test("a file that is not audio is refused before any upload", async () => {
  await mount(IDLE);
  await pickFile("photo.png", "image/png");
  expect(uploads).toEqual([]);
  expect(banners("error")).toEqual(["Unsupported file type: image/png"]);
  expect(preview()?.mode).toBe("silence");
});

test("toggling Loop on an enabled file hot-swaps it with the new loop value", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  expect(loopButton()["aria-pressed"]).toBe(false);
  await click("aria-label", "Loop: off — tap to toggle");
  expect(calls.slice(1)).toEqual([
    {
      action: "mic.switch",
      params: { source: "file", target: "/tmp/speech.wav", loop: true, udid: UDID },
    },
  ]);
  expect(loopButton()["aria-pressed"]).toBe(true);
  expect(primary()).toBe("Disable");
});

test("Loop is off without a file, and a toggle before Enable only changes the next enable", async () => {
  await mount(IDLE);
  expect(loopButton().disabled).toBe(true);
  await pickFile("speech.wav");
  expect(loopButton().disabled).toBe(false);
  await click("aria-label", "Loop: off — tap to toggle");
  expect(calls).toEqual([]);
  await click("aria-label", "Enable");
  expect(calls.map((call) => call.params.loop)).toEqual([true]);
});

test("the browser microphone enables the stream source and sends audio only after it lands", async () => {
  await mount(IDLE);
  let release!: () => void;
  actionGates.set(
    "mic.enable",
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  await pickBrowser();
  expect(preview()?.mode).toBe("browser");
  expect(calls).toEqual([]);
  await click("aria-label", "Enable");
  expect(opens.map((options) => options.udid)).toEqual([UDID]);
  expect(calls).toEqual([{ action: "mic.enable", params: { source: "stream", udid: UDID } }]);
  // The server refuses audio from a socket that has not claimed the stream yet.
  expect(sessionLog).toEqual([]);
  release();
  await settle();
  expect(sessionLog).toEqual(["start"]);
  expect(heldMic?.udid).toBe(UDID);
  expect(preview()).toMatchObject({ mode: "browser", micName: "Test microphone" });
  expect(primary()).toBe("Disable");
});

test("a framed preview without the microphone asks its page and opens nothing", async () => {
  await mount(IDLE);
  frameBlocked = true;
  await pickBrowser();
  expect(frameRequests).toEqual(["microphone"]);
  expect(banners("error")).toEqual(["frame blocked"]);
  expect(opens).toEqual([]);
  expect(preview()?.mode).toBe("silence");
});

test("a browser with no microphone API says so", async () => {
  await mount(IDLE);
  micSupported = false;
  await pickBrowser();
  expect(banners("error")).toEqual(["unsupported"]);
  expect(opens).toEqual([]);
});

test("picking the browser microphone while a file plays hot-swaps to the stream", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  await pickBrowser();
  expect(calls.slice(1)).toEqual([
    { action: "mic.switch", params: { source: "stream", udid: UDID } },
  ]);
  expect(sessionLog).toEqual(["start"]);
  expect(primary()).toBe("Disable");
});

test("switching from the browser to a file keeps the stream sending until the switch lands", async () => {
  await mount(IDLE);
  await pickBrowser();
  await click("aria-label", "Enable");
  let release!: () => void;
  actionGates.set(
    "mic.switch",
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  await pickFile("speech.wav");
  expect(calls.slice(1)).toEqual([
    {
      action: "mic.switch",
      params: { source: "file", target: "/tmp/speech.wav", loop: false, udid: UDID },
    },
  ]);
  // The helper plays the stream until the file commits, so the session is not stopped before that.
  expect(sessionLog).toEqual(["start"]);
  expect(audioStops).toEqual([]);
  expect(heldMic).toBeNull();
  release();
  await settle();
  expect(sessionLog).toEqual(["start", "stop"]);
  expect(preview()).toMatchObject({ mode: "file", fileName: "speech.wav" });
  expect(pill()).toBe("armed");
  expect(banners("error")).toEqual([]);
});

test("Clear on a playing source switches the helper to silence and offers Enable again", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  await click("aria-label", "Clear source");
  expect(calls.slice(1)).toEqual([
    { action: "mic.switch", params: { source: "silence", udid: UDID } },
  ]);
  expect(preview()?.mode).toBe("silence");
  expect(primary()).toBe("Enable");
  expect(pill()).toBe("ready");
});

test("Clear on a source that is not enabled sends nothing", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Clear source");
  expect(calls).toEqual([]);
  expect(preview()?.mode).toBe("silence");
  expect(find("aria-label", "Clear source")).toBeUndefined();
});

test("Disable stops the feed, releases the browser microphone, and keeps the selection", async () => {
  await mount(IDLE);
  await pickBrowser();
  await click("aria-label", "Enable");
  await click("aria-label", "Disable");
  expect(calls.slice(1)).toEqual([{ action: "mic.disable", params: { udid: UDID } }]);
  expect(sessionLog).toEqual(["start", "stop"]);
  expect(heldMic).toBeNull();
  expect(primary()).toBe("Enable");
  expect(pill()).toBe("ready");
  expect(preview()?.mode).toBe("browser");
  // The helper is gone until the next enable: that is Ready, not Disconnected.
  await pollStatus({ alive: false });
  expect(pill()).toBe("ready");
});

test("a file that reached its end offers Enable to re-arm and Replay to play immediately", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  await pollStatus({ ...PLAYING, loop: false });
  expect(pill()).toBe("active");
  expect(playButton()?.["aria-label"]).toBe("Replay");
  await pollStatus({
    ...PLAYING,
    playbackState: "ended",
    loop: false,
    connected: false,
  });
  expect(pill()).toBe("ready");
  expect(primary()).toBe("Enable");
  expect(playButton()?.["aria-label"]).toBe("Replay");
  expect(preview()).toMatchObject({ mode: "file", fileName: "speech.wav" });
  await click("aria-label", "Enable");
  expect(calls.map((call) => call.action)).toEqual(["mic.enable", "mic.enable"]);
  expect(calls[1]!.params).toEqual({
    source: "file",
    target: "/tmp/speech.wav",
    loop: false,
    udid: UDID,
  });
});

test("Play now sends mic.play from armed state and Replay restarts an ended file", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  expect(pill()).toBe("armed");
  expect(playButton()?.["aria-label"]).toBe("Play now");

  await click("aria-label", "Play now");
  expect(calls.slice(1)).toEqual([{ action: "mic.play", params: { udid: UDID } }]);
  expect(pill()).toBe("active");
  expect(playButton()?.["aria-label"]).toBe("Replay");

  await pollStatus({ ...ARMED, playbackState: "ended" });
  expect(pill()).toBe("ready");
  expect(primary()).toBe("Enable");
  expect(playButton()?.["aria-label"]).toBe("Replay");

  await click("aria-label", "Replay");
  expect(calls.slice(2)).toEqual([{ action: "mic.play", params: { udid: UDID } }]);
  expect(pill()).toBe("active");
  expect(primary()).toBe("Disable");
});

test("a failed Play now surfaces the error banner without leaving the panel busy", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  failingActions.push("mic.play");
  failureStderr = "Select an audio file before playing.";
  await click("aria-label", "Play now");
  expect(banners("error")).toEqual(["Select an audio file before playing."]);
  expect(playButton()?.disabled).not.toBe(true);
  expect(primary()).toBe("Disable");
});

test("an armed file started outside the panel shows Armed, Disable, and Play now", async () => {
  await mount({ ...ARMED, arg: "/tmp/tone.wav", loop: false });
  expect(preview()).toMatchObject({ mode: "file", fileName: "tone.wav" });
  expect(loopButton()["aria-pressed"]).toBe(false);
  expect(primary()).toBe("Disable");
  expect(pill()).toBe("armed");
  expect(playButton()?.["aria-label"]).toBe("Play now");
  expect(calls).toEqual([]);
});

test("a feed started outside the panel is shown with its file and loop setting", async () => {
  await mount({ ...PLAYING, arg: "/tmp/tone.wav", loop: false });
  expect(preview()).toMatchObject({ mode: "file", fileName: "tone.wav" });
  expect(loopButton()["aria-pressed"]).toBe(false);
  expect(primary()).toBe("Disable");
  expect(pill()).toBe("active");
  expect(find("open", true)).toBeDefined();
  expect(calls).toEqual([]);
});

test("a source changed by another session replaces the shown one without a switch", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  await pollStatus({ ...PLAYING, loop: false });
  await pollStatus({ ...PLAYING, arg: "/tmp/tone.wav", loop: false });
  expect(preview()).toMatchObject({ mode: "file", fileName: "tone.wav" });
  expect(calls.length).toBe(1);
  await pollStatus(IDLE);
  expect(preview()?.mode).toBe("silence");
  expect(primary()).toBe("Enable");
  expect(calls.length).toBe(1);
});

test("another session taking the source away stops this tab's microphone and says why", async () => {
  await mount(IDLE);
  await pickBrowser();
  await click("aria-label", "Enable");
  await pollStatus({ ...PLAYING, loop: true });
  expect(sessionLog).toEqual(["start", "stop"]);
  expect(preview()).toMatchObject({ mode: "file", fileName: "speech.wav" });
  expect(banners("warning")).toEqual([
    "The microphone source changed in another session. Pick Browser microphone to reconnect this tab.",
  ]);
  expect(calls.length).toBe(1);
});

test("a stream with no tab sending audio is Disconnected and says how to connect", async () => {
  await mount({ alive: true, source: "stream", connected: false });
  expect(pill()).toBe("disconnected");
  expect(preview()?.mode).toBe("browser");
  expect(primary()).toBe("Disable");
  expect(banners("warning")).toEqual([
    "This tab is not sending microphone audio. Pick Browser microphone to connect it.",
  ]);
  await pickBrowser();
  expect(calls).toEqual([{ action: "mic.switch", params: { source: "stream", udid: UDID } }]);
  expect(sessionLog).toEqual(["start"]);
  expect(banners("warning")).toEqual([]);
});

test("a browser microphone failure releases the helper's stream and shows the reason", async () => {
  await mount(IDLE);
  await pickBrowser();
  await click("aria-label", "Enable");
  reportBrowserMicFailure(UDID, opens[0]!.signal as never, "wrong controller", "track-ended");
  await settle();
  expect(banners("error")).toEqual([]);
  const held = heldMic!;
  reportBrowserMicFailure(UDID, held.abort, "The microphone stopped.", "track-ended");
  await settle();
  expect(banners("error")).toEqual(["The microphone stopped."]);
  expect(pill()).toBe("disconnected");
  expect(primary()).toBe("Enable");
  expect(audioStops).toEqual([UDID]);
  expect(held.abort.signal.aborted).toBe(true);
});

test("a failed switch shows the helper's reason and returns to the source it kept", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  status = { ...PLAYING, loop: false };
  failingActions.push("mic.switch");
  await pickFile("broken.wav");
  expect(calls[1]).toEqual({
    action: "mic.switch",
    params: { source: "file", target: "/tmp/broken.wav", loop: false, udid: UDID },
  });
  expect(banners("error")).toEqual(["could not open audio file"]);
  expect(preview()).toMatchObject({ mode: "file", fileName: "speech.wav" });
  expect(primary()).toBe("Disable");
  // The readback matches the helper, so nothing retries the failed file.
  expect(calls.length).toBe(2);
});

test("a failed enable shows the reason and stays disabled", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  failingActions.push("mic.enable");
  failureStderr = "audio file not found";
  await click("aria-label", "Enable");
  expect(banners("error")).toEqual(["audio file not found"]);
  expect(primary()).toBe("Enable");
  expect(pill()).toBe("ready");
});

test("Cancel during the permission prompt stops the late microphone and sends nothing", async () => {
  await mount({ alive: false });
  let complete!: (session: TestSession) => void;
  openMic = () =>
    new Promise((resolve) => {
      complete = resolve;
    });
  await pickBrowser();
  await click("aria-label", "Enable");
  expect(primary()).toBe("Cancel");
  await click("aria-label", "Cancel");
  expect(primary()).toBe("Enable");
  expect(opens[0]!.signal.aborted).toBe(true);
  complete({
    label: "Late microphone",
    start() {
      sessionLog.push("start");
    },
    stop() {
      sessionLog.push("stop");
    },
  });
  await settle();
  expect(sessionLog).toEqual(["stop"]);
  expect(calls).toEqual([]);
  expect(audioStops).toEqual([]);
});

test("a failed status poll keeps the browser microphone, a dead helper stops it", async () => {
  await mount(IDLE);
  await pickBrowser();
  await click("aria-label", "Enable");
  await pollStatus(null);
  await pollStatus({ alive: true, error: "helper timeout" });
  expect(sessionLog).toEqual(["start"]);
  expect(primary()).toBe("Disable");
  await pollStatus({ alive: false });
  expect(sessionLog).toEqual(["start", "stop"]);
  expect(primary()).toBe("Enable");
});

test("closing the panel keeps a running browser microphone, and reopening adopts it", async () => {
  await mount(IDLE);
  await pickBrowser();
  await click("aria-label", "Enable");
  for (const cleanup of cleanups.splice(0)) cleanup();
  await flush();
  expect(sessionLog).toEqual(["start"]);
  expect(audioStops).toEqual([]);
  expect(heldMic?.udid).toBe(UDID);

  slots.length = 0;
  await mount({ alive: true, source: "stream", connected: true });
  expect(preview()).toMatchObject({ mode: "browser", micName: "Test microphone" });
  expect(primary()).toBe("Disable");
  expect(pill()).toBe("active");
  expect(banners("warning")).toEqual([]);
  expect(sessionLog).toEqual(["start"]);
  expect(calls.length).toBe(1);
});

test("a microphone that failed while the panel was closed shows its reason on reopen", async () => {
  failedMicMessage = "The microphone stopped.";
  await mount({ alive: true, source: "stream", connected: false });
  expect(banners("error")).toEqual(["The microphone stopped."]);
  expect(pill()).toBe("disconnected");
});

test("page hide cancels a pending microphone request without leaving the panel busy", async () => {
  await mount(IDLE);
  let complete!: (session: TestSession) => void;
  openMic = () =>
    new Promise((resolve) => {
      complete = resolve;
    });
  await pickBrowser();
  await click("aria-label", "Enable");
  expect(primary()).toBe("Cancel");
  pagehide?.();
  await settle();
  expect(primary()).toBe("Enable");
  expect(find("aria-label", "Choose microphone source")?.disabled).toBe(false);
  complete({
    label: "Late microphone",
    start() {},
    stop: () => sessionLog.push("stop"),
  });
  await settle();
  expect(sessionLog).toEqual(["stop"]);
});

test("a transient helper timeout preserves the hookHealthError banner and error pill", async () => {
  const hookMsg = "CoreAudio HAL hook missing symbol";
  await mount({ ...IDLE, hookHealthError: hookMsg });
  expect(pill()).toBe("error");
  expect(banners("error")).toEqual([hookMsg]);

  await pollStatus({ alive: true, error: "helper timeout" });
  expect(pill()).toBe("error");
  expect(banners("error")).toEqual([hookMsg]);

  await pollStatus(IDLE);
  expect(pill()).toBe("ready");
  expect(banners("error")).toEqual([]);
});

test("an initial idle silence poll after a failed poll does not wipe a picked file", async () => {
  await mount(null);
  await pickFile("voice.wav");
  expect(preview()).toMatchObject({ mode: "file", fileName: "voice.wav" });

  await pollStatus(IDLE);
  expect(preview()).toMatchObject({ mode: "file", fileName: "voice.wav" });
});

test("cancelling a pending browser enable keeps Browser microphone across subsequent idle polls", async () => {
  await mount(IDLE);
  openMic = ({ signal }) =>
    new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    });
  await pickBrowser();
  await click("aria-label", "Enable");
  expect(primary()).toBe("Cancel");

  await click("aria-label", "Cancel");
  expect(primary()).toBe("Enable");
  expect(preview()).toMatchObject({ mode: "browser" });

  await pollStatus(IDLE);
  expect(preview()).toMatchObject({ mode: "browser" });
});

test("clearing an active browser microphone stops capture and switches the helper to silence", async () => {
  await mount(IDLE);
  await pickBrowser();
  await click("aria-label", "Enable");
  expect(primary()).toBe("Disable");
  expect(sessionLog).toEqual(["start"]);

  await click("aria-label", "Clear source");
  expect(calls.at(-1)).toEqual({
    action: "mic.switch",
    params: { udid: UDID, source: "silence" },
  });
  expect(sessionLog).toEqual(["start", "stop"]);
  expect(primary()).toBe("Enable");
  expect(preview()).toMatchObject({ mode: "silence" });
});

test("a rejected file switch keeps the browser microphone sending when the helper kept stream", async () => {
  await mount(IDLE);
  await pickBrowser();
  await click("aria-label", "Enable");
  expect(sessionLog).toEqual(["start"]);

  status = { alive: true, source: "stream", connected: true };
  failingActions.push("mic.switch");
  failureStderr = "could not decode audio file";
  await pickFile("broken.wav");

  expect(sessionLog).toEqual(["start"]);
  expect(heldMic?.udid).toBe(UDID);
  expect(preview()).toMatchObject({ mode: "browser", micName: "Test microphone" });
  expect(primary()).toBe("Disable");
  expect(banners("error")).toEqual(["could not decode audio file"]);
  expect(banners("warning")).toEqual([]);
});

test("recovery retries a live timeout status reply before it decides whether to stop the browser mic", async () => {
  await mount(IDLE);
  await pickBrowser();
  await click("aria-label", "Enable");
  expect(sessionLog).toEqual(["start"]);

  const fetchesBefore = fetched.length;
  statusQueue.push(
    { alive: true, error: "helper timeout" },
    { alive: true, source: "stream", connected: true },
  );
  failingActions.push("mic.switch");
  failureStderr = "could not decode audio file";
  await pickFile("broken.wav");
  // Wait past the 200 ms status retry delay so the second read lands.
  await Bun.sleep(250);
  await settle();

  expect(fetched.length - fetchesBefore).toBe(2);
  expect(sessionLog).toEqual(["start"]);
  expect(heldMic?.udid).toBe(UDID);
  expect(preview()).toMatchObject({ mode: "browser", micName: "Test microphone" });
  expect(primary()).toBe("Disable");
  expect(banners("error")).toEqual(["could not decode audio file"]);
  expect(banners("warning")).toEqual([]);
});

test("primary button disables as Enabling once browser permission resolves and mic.enable is in flight", async () => {
  await mount(IDLE);
  let release!: () => void;
  actionGates.set(
    "mic.enable",
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  await pickBrowser();
  await click("aria-label", "Enable");

  // Permission resolved and mic.enable is in flight: Cancel is gone and Enable/Clear are disabled.
  expect(primary()).toBe("Enable");
  expect(find("aria-label", "Enable")?.disabled).toBe(true);
  expect(find("aria-label", "Clear source")?.disabled).toBe(true);
  expect(calls).toEqual([{ action: "mic.enable", params: { source: "stream", udid: UDID } }]);

  release();
  await settle();
  expect(primary()).toBe("Disable");
  expect(sessionLog).toEqual(["start"]);
});

test("Clear on an ended one-shot file switches the helper to silence so later polls do not restore it", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  await pollStatus({
    ...PLAYING,
    playbackState: "ended",
    loop: false,
    connected: false,
  });
  expect(primary()).toBe("Enable");
  expect(preview()).toMatchObject({ mode: "file", fileName: "speech.wav" });

  await click("aria-label", "Clear source");
  expect(calls.at(-1)).toEqual({
    action: "mic.switch",
    params: { source: "silence", udid: UDID },
  });
  expect(preview()?.mode).toBe("silence");
  expect(primary()).toBe("Enable");

  await pollStatus(IDLE);
  expect(preview()?.mode).toBe("silence");
  expect(primary()).toBe("Enable");
});

test("external CLI file basename disables Loop and replays via mic.play", async () => {
  await mount({
    alive: true,
    source: "file",
    playbackState: "ended",
    arg: "external-clip.wav",
    loop: false,
    connected: false,
  });
  expect(preview()).toMatchObject({ mode: "file", fileName: "external-clip.wav" });
  expect(loopButton().disabled).toBe(true);
  expect(primary()).toBe("Enable");

  await click("aria-label", "Enable");
  expect(calls).toEqual([{ action: "mic.play", params: { udid: UDID } }]);
  expect(primary()).toBe("Disable");
  expect(pill()).toBe("active");
});

test("browser mic failing during startup while switching from a playing file restores the file with no retry loop", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  await pollStatus({ ...PLAYING, loop: false });
  expect(pill()).toBe("active");

  status = { ...PLAYING, loop: false };
  openMic = async () => {
    throw new Error(
      "The microphone stopped before it could start. Pick Browser microphone to retry.",
    );
  };
  await pickBrowser();

  expect(banners("error")).toEqual([
    "The microphone stopped before it could start. Pick Browser microphone to retry.",
  ]);
  expect(preview()).toMatchObject({ mode: "file", fileName: "speech.wav" });
  expect(pill()).toBe("active");
  expect(primary()).toBe("Disable");
  expect(opens).toHaveLength(1);
  expect(calls).toHaveLength(1);

  await pollStatus({ ...PLAYING, loop: false });
  await pollStatus({ ...PLAYING, loop: false });
  expect(opens).toHaveLength(1);
  expect(preview()).toMatchObject({ mode: "file", fileName: "speech.wav" });
});

test("disabling an external CLI file clears its redacted basename so re-Enable asks for a source", async () => {
  await mount({
    alive: true,
    source: "file",
    playbackState: "playing",
    arg: "external-clip.wav",
    loop: true,
    connected: true,
  });
  expect(preview()).toMatchObject({ mode: "file", fileName: "external-clip.wav" });
  expect(primary()).toBe("Disable");

  await click("aria-label", "Disable");
  expect(calls).toEqual([{ action: "mic.disable", params: { udid: UDID } }]);
  expect(preview()?.mode).toBe("silence");
  expect(loopButton()["aria-pressed"]).toBe(false);
  expect(primary()).toBe("Enable");

  await click("aria-label", "Enable");
  expect(calls).toHaveLength(1);
  expect(banners("warning")).toEqual([
    "Choose an audio file or Browser microphone, then click Enable.",
  ]);
});

test("helper death on an external CLI file clears its redacted basename", async () => {
  await mount({
    alive: true,
    source: "file",
    playbackState: "playing",
    arg: "external-clip.wav",
    loop: true,
    connected: true,
  });
  expect(preview()).toMatchObject({ mode: "file", fileName: "external-clip.wav" });

  await pollStatus({ alive: false });
  expect(preview()?.mode).toBe("silence");
  expect(loopButton()["aria-pressed"]).toBe(false);
  expect(primary()).toBe("Enable");

  await click("aria-label", "Enable");
  expect(calls).toEqual([]);
  expect(banners("warning")).toEqual([
    "Choose an audio file or Browser microphone, then click Enable.",
  ]);
});

test("failed mic.switch followed by a transient helper timeout preserves enabled state and recovers on next poll", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  await pollStatus({ ...PLAYING, loop: false });
  expect(pill()).toBe("active");
  expect(primary()).toBe("Disable");
  expect(playButton()?.["aria-label"]).toBe("Replay");

  statusQueue.push({ alive: true, error: "helper timeout" });
  failingActions.push("mic.switch");
  await pickFile("broken.wav");

  expect(banners("error")).toEqual(["could not open audio file"]);
  expect(primary()).toBe("Disable");
  expect(pill()).toBe("active");
  expect(calls).toHaveLength(2);

  await pollStatus({ ...PLAYING, loop: false });
  expect(preview()).toMatchObject({ mode: "file", fileName: "speech.wav" });
  expect(primary()).toBe("Disable");
  expect(pill()).toBe("active");
  expect(calls).toHaveLength(2);
});

test("failed Clear on an ended file followed by a transient helper timeout does not corrupt state", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  await pollStatus({ ...PLAYING, playbackState: "ended", loop: false, connected: false });
  expect(primary()).toBe("Enable");

  statusQueue.push({ alive: true, error: "helper timeout" });
  failingActions.push("mic.switch");
  await click("aria-label", "Clear source");

  expect(banners("error")).toEqual(["could not open audio file"]);
  expect(primary()).toBe("Enable");
  expect(pill()).toBe("ready");
  expect(find("aria-label", "Choose microphone source")?.disabled).toBe(false);

  await pollStatus({ ...PLAYING, playbackState: "ended", loop: false, connected: false });
  expect(preview()).toMatchObject({ mode: "file", fileName: "speech.wav" });
});

test("0-byte audio file is rejected before upload", async () => {
  await mount(IDLE);
  const input = find("type", "file");
  expect(input).toBeDefined();
  const empty = new File([], "empty.wav", { type: "audio/wav" });
  await (input!.onChange as (event: unknown) => Promise<void>)({
    currentTarget: { files: [empty], value: "empty.wav" },
  });
  await settle();
  expect(uploads).toEqual([]);
  expect(banners("error")).toEqual(["Audio file is empty."]);
  expect(preview()?.mode).toBe("silence");
});

test("Source button disables while uploading and stale concurrent uploads are ignored", async () => {
  await mount(IDLE);
  let resolveFirst!: (path: string) => void;
  let resolveSecond!: (path: string) => void;
  uploadImpl = (file, prefix, ext) => {
    uploads.push({ name: file.name, prefix, ext });
    if (file.name === "first.wav") {
      return new Promise<string>((resolve) => {
        resolveFirst = resolve;
      });
    }
    return new Promise<string>((resolve) => {
      resolveSecond = resolve;
    });
  };

  const input = find("type", "file")!;
  const firstFile = new File([new Uint8Array([1, 2])], "first.wav", { type: "audio/wav" });
  const firstUpload = (input.onChange as (event: unknown) => Promise<void>)({
    currentTarget: { files: [firstFile], value: "first.wav" },
  });
  render();
  expect(preview()?.mode).toBe("uploading");
  expect(find("aria-label", "Choose microphone source")?.disabled).toBe(true);

  const secondFile = new File([new Uint8Array([3, 4])], "second.wav", { type: "audio/wav" });
  const secondUpload = (input.onChange as (event: unknown) => Promise<void>)({
    currentTarget: { files: [secondFile], value: "second.wav" },
  });
  resolveSecond("/tmp/second.wav");
  await secondUpload;
  await settle();
  expect(preview()).toMatchObject({ mode: "file", fileName: "second.wav" });
  expect(find("aria-label", "Choose microphone source")?.disabled).toBe(false);

  // Stale first upload resolves later and must not overwrite second.wav.
  resolveFirst("/tmp/first.wav");
  await firstUpload;
  await settle();
  expect(preview()).toMatchObject({ mode: "file", fileName: "second.wav" });
  expect(banners("error")).toEqual([]);
});

test("onBrowserMicFailure matches simulator UDIDs case-insensitively", async () => {
  await mount(IDLE);
  await pickBrowser();
  await click("aria-label", "Enable");
  const held = heldMic!;
  reportBrowserMicFailure(UDID.toLowerCase(), held.abort, "The microphone stopped.", "track-ended");
  await settle();
  expect(banners("error")).toEqual(["The microphone stopped."]);
  expect(pill()).toBe("disconnected");
  expect(primary()).toBe("Enable");
  expect(audioStops).toEqual([UDID]);
});

test("mic.enable JSON stdout with playing state marks the pill Active and shows Replay", async () => {
  await mount(IDLE);
  actionStdouts.set("mic.enable", JSON.stringify({ playbackState: "playing", connected: true }));
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  expect(pill()).toBe("active");
  expect(playButton()?.["aria-label"]).toBe("Replay");
  expect(primary()).toBe("Disable");
});

const ENDED = { ...PLAYING, playbackState: "ended", loop: false, connected: false };
const STREAM = { alive: true, source: "stream", connected: true };
// The abort controller of the running browser session. A switch away releases the held session.
const leavingSession = () => ({ abort: heldMic!.abort });

test("a poll that finds the ended file playing again does not open the browser microphone the user picked", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  await pollStatus({ ...PLAYING, loop: false });
  await pollStatus(ENDED);
  expect(primary()).toBe("Enable");

  // The user picks the browser microphone and does not click Enable.
  await pickBrowser();
  expect(preview()?.mode).toBe("browser");
  expect(opens).toEqual([]);
  await pollStatus(ENDED);
  expect(preview()?.mode).toBe("browser");

  // Another tab or the CLI plays the same file again.
  await pollStatus({ ...PLAYING, loop: false });
  await pollStatus({ ...PLAYING, loop: false });
  expect(opens).toEqual([]);
  expect(sessionLog).toEqual([]);
  expect(calls.map((call) => call.action)).toEqual(["mic.enable"]);
  // The panel shows the feed that plays, not the source that was never enabled.
  expect(preview()).toMatchObject({ mode: "file", fileName: "speech.wav" });
  expect(primary()).toBe("Disable");
  expect(pill()).toBe("active");
});

test("a poll that finds the ended file playing again does not switch to a file the user staged", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  await pollStatus({ ...PLAYING, loop: false });
  await pollStatus(ENDED);

  await pickFile("other.wav");
  expect(preview()).toMatchObject({ mode: "file", fileName: "other.wav" });
  await click("aria-label", "Loop: off — tap to toggle");
  expect(calls.map((call) => call.action)).toEqual(["mic.enable"]);

  await pollStatus({ ...PLAYING, loop: false });
  await pollStatus({ ...PLAYING, loop: false });
  expect(calls.map((call) => call.action)).toEqual(["mic.enable"]);
  expect(preview()).toMatchObject({ mode: "file", fileName: "speech.wav" });
  expect(loopButton()["aria-pressed"]).toBe(false);
  expect(primary()).toBe("Disable");
});

test("a file whose upload ends after another session replayed the ended file waits for Enable", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  await pollStatus({ ...PLAYING, loop: false });
  await pollStatus(ENDED);

  let finishUpload!: (path: string) => void;
  uploadImpl = (file, prefix, ext) => {
    uploads.push({ name: file.name, prefix, ext });
    return new Promise<string>((resolve) => {
      finishUpload = resolve;
    });
  };
  const input = find("type", "file")!;
  const file = new File([new Uint8Array([1, 2])], "slow.wav", { type: "audio/wav" });
  const upload = (input.onChange as (event: unknown) => Promise<void>)({
    currentTarget: { files: [file], value: "slow.wav" },
  });
  await settle();
  // The panel still shows the ended file, so this poll changes only the enabled state.
  await pollStatus({ ...PLAYING, loop: false });
  expect(preview()?.mode).toBe("uploading");
  expect(primary()).toBe("Disable");

  finishUpload("/tmp/slow.wav");
  await upload;
  await settle();
  // The user picked the file while nothing was enabled, so it does not replace the replay.
  expect(calls.map((call) => call.action)).toEqual(["mic.enable"]);
  await pollStatus({ ...PLAYING, loop: false });
  expect(calls.map((call) => call.action)).toEqual(["mic.enable"]);
  expect(preview()).toMatchObject({ mode: "file", fileName: "speech.wav" });
});

test("a refused microphone and a failed status read show the playing file again on the next poll, with no second request", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  await pollStatus({ ...PLAYING, loop: false });

  openMic = async () => {
    throw Object.assign(new Error("Microphone access was refused."), { name: "NotAllowedError" });
  };
  // The status read after the failed switch gets no answer from the helper.
  status = { alive: true, error: "helper timeout" };
  await pickBrowser();
  expect(opens).toHaveLength(1);
  expect(banners("error")).toEqual(["Microphone access was refused."]);
  // No read landed, so the panel still has the source that the user picked.
  expect(preview()?.mode).toBe("browser");

  await pollStatus({ ...PLAYING, loop: false });
  expect(preview()).toMatchObject({ mode: "file", fileName: "speech.wav" });
  expect(primary()).toBe("Disable");
  expect(pill()).toBe("active");
  expect(banners("error")).toEqual(["Microphone access was refused."]);

  await pollStatus({ ...PLAYING, loop: false });
  expect(opens).toHaveLength(1);
  expect(calls.map((call) => call.action)).toEqual(["mic.enable"]);
});

for (const reason of ["track-ended", "claim-ended"] as const) {
  test(`the outgoing browser microphone that fails (${reason}) during a switch to a file leaves no error`, async () => {
    await mount(IDLE);
    await pickBrowser();
    await click("aria-label", "Enable");
    const { abort } = leavingSession();
    let release!: () => void;
    actionGates.set(
      "mic.switch",
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    await pickFile("speech.wav");
    expect(calls.at(-1)?.action).toBe("mic.switch");

    reportBrowserMicFailure(UDID, abort, "The microphone stopped.", reason);
    await settle();
    expect(banners("error")).toEqual([]);
    // The switch is still in flight: the panel did not give it up.
    expect(find("aria-label", "Choose microphone source")?.disabled).toBe(true);

    release();
    await settle();
    expect(banners("error")).toEqual([]);
    expect(preview()).toMatchObject({ mode: "file", fileName: "speech.wav" });
    expect(primary()).toBe("Disable");
    expect(pill()).toBe("armed");
    expect(audioStops).toEqual([]);
  });
}

test("a closed preview connection during a switch away from the browser microphone still fails the feed", async () => {
  await mount(IDLE);
  await pickBrowser();
  await click("aria-label", "Enable");
  const { abort } = leavingSession();
  actionGates.set("mic.switch", new Promise(() => {}));
  await pickFile("speech.wav");

  reportBrowserMicFailure(UDID, abort, "The preview connection closed.", "disconnected");
  await settle();
  expect(banners("error")).toEqual(["The preview connection closed."]);
  expect(primary()).toBe("Enable");
  expect(pill()).toBe("disconnected");
  expect(find("aria-label", "Choose microphone source")?.disabled).toBe(false);
});

test("a rejected file switch reports the browser microphone that ended during the switch", async () => {
  await mount(IDLE);
  await pickBrowser();
  await click("aria-label", "Enable");
  const { abort } = leavingSession();
  let release!: () => void;
  actionGates.set(
    "mic.switch",
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  status = STREAM;
  failingActions.push("mic.switch");
  await pickFile("broken.wav");
  reportBrowserMicFailure(UDID, abort, "The microphone stopped.", "track-ended");
  await settle();
  expect(banners("error")).toEqual([]);

  release();
  await settle();
  // The helper kept the stream, but this tab has no capture to send to it.
  expect(banners("error")).toEqual(["The microphone stopped."]);
  expect(preview()?.mode).toBe("browser");
  expect(primary()).toBe("Enable");
  expect(pill()).toBe("disconnected");
  expect(heldMic).toBeNull();
  expect(sessionLog).toEqual(["start", "stop"]);
});

test("a feed that the server ended is selected again when the user picks Browser microphone", async () => {
  await mount(IDLE);
  await pickBrowser();
  await click("aria-label", "Enable");
  reportBrowserMicFailure(UDID, heldMic!.abort, "This tab no longer sends audio.", "claim-ended");
  await settle();
  expect(banners("error")).toEqual(["This tab no longer sends audio."]);
  expect(sessionLog).toEqual(["start", "stop"]);

  // The helper still has the stream as its source, with no tab that sends audio.
  await pollStatus({ alive: true, source: "stream", connected: false });
  expect(opens).toHaveLength(1);
  expect(pill()).toBe("disconnected");

  await pickBrowser();
  expect(opens).toHaveLength(2);
  expect(calls.map((call) => [call.action, call.params.source])).toEqual([
    ["mic.enable", "stream"],
    ["mic.switch", "stream"],
  ]);
  expect(sessionLog).toEqual(["start", "stop", "start"]);
  expect(banners("error")).toEqual([]);
});

for (const reason of ["claim-ended", "disconnected", "track-ended"] as const) {
  test(`Clear after this tab's browser microphone stopped (${reason}) does not silence the source of another session`, async () => {
    await mount(IDLE);
    await pickBrowser();
    await click("aria-label", "Enable");
    // Another tab switches the helper to a file. This tab's feed stops before its next poll.
    reportBrowserMicFailure(UDID, heldMic!.abort, "This tab no longer sends audio.", reason);
    await settle();
    expect(primary()).toBe("Enable");
    expect(preview()?.mode).toBe("browser");

    await click("aria-label", "Clear source");
    expect(calls.map((call) => call.action)).toEqual(["mic.enable"]);
    expect(preview()?.mode).toBe("silence");
    expect(banners("error")).toEqual([]);
    // Clear changed only the panel, so no action is in flight.
    expect(find("aria-label", "Choose microphone source")?.disabled).toBe(false);

    // The file of the other tab still plays, and the next poll shows it.
    await pollStatus({ ...PLAYING, loop: false });
    expect(preview()).toMatchObject({ mode: "file", fileName: "speech.wav" });
    expect(primary()).toBe("Disable");
    expect(pill()).toBe("active");
    expect(calls.map((call) => call.action)).toEqual(["mic.enable"]);
  });
}

// Starts a switch from the running browser microphone to `speech.wav`, then closes the preview
// connection before the reply to `mic.switch` comes: the feed fails, and the action is rejected.
async function closeConnectionDuringSwitchToFile() {
  await mount(IDLE);
  await pickBrowser();
  await click("aria-label", "Enable");
  const { abort } = leavingSession();
  let rejectSwitch!: (error: Error) => void;
  actionGates.set(
    "mic.switch",
    new Promise((_resolve, reject) => {
      rejectSwitch = reject;
    }),
  );
  await pickFile("speech.wav");
  expect(calls.at(-1)?.action).toBe("mic.switch");
  reportBrowserMicFailure(UDID, abort, "The preview connection closed.", "disconnected");
  rejectSwitch(new Error("WebSocket closed"));
  await settle();
  // The next action opens a new connection.
  actionGates.delete("mic.switch");
  expect(primary()).toBe("Enable");
  expect(preview()).toMatchObject({ mode: "file", fileName: "speech.wav" });
}
const SWITCH_TO_FILE_CALLS = [
  ["mic.enable", "stream"],
  ["mic.switch", "file"],
];
const sentSources = () => calls.map((call) => [call.action, call.params.source]);

test("Clear after the preview connection closed during a switch from the browser microphone to a file sends nothing", async () => {
  await closeConnectionDuringSwitchToFile();

  // The helper did not confirm the file: it can have the stream, or the source of another session.
  await click("aria-label", "Clear source");
  expect(sentSources()).toEqual(SWITCH_TO_FILE_CALLS);
  expect(preview()?.mode).toBe("silence");
  expect(banners("error")).toEqual([]);
  expect(find("aria-label", "Choose microphone source")?.disabled).toBe(false);

  // Another tab sends the stream, and the next poll shows it.
  await pollStatus(STREAM);
  expect(preview()?.mode).toBe("browser");
  expect(primary()).toBe("Disable");
  expect(sentSources()).toEqual(SWITCH_TO_FILE_CALLS);
});

test("a switch to a file that landed although the preview connection closed keeps the name of the file", async () => {
  uploadImpl = async () => "/tmp/serve-sim-micsrc-1.wav";
  await closeConnectionDuringSwitchToFile();

  await pollStatus({ ...ARMED, arg: "/tmp/serve-sim-micsrc-1.wav" });
  expect(preview()).toMatchObject({ mode: "file", fileName: "speech.wav" });
  expect(primary()).toBe("Disable");
  expect(pill()).toBe("armed");
  expect(sentSources()).toEqual(SWITCH_TO_FILE_CALLS);
});

test("a pick of Browser microphone during a switch from it to a file selects the stream again", async () => {
  await mount(IDLE);
  await pickBrowser();
  await click("aria-label", "Enable");
  // The menu stays open while a dropped file starts the switch.
  await click("aria-label", "Choose microphone source");
  let release!: () => void;
  actionGates.set(
    "mic.switch",
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  await pickFile("speech.wav");
  await click("children", "Browser microphone");
  // One operation at a time: the microphone opens when the switch to the file has its reply.
  expect(opens).toHaveLength(1);
  expect(sessionLog).toEqual(["start"]);

  release();
  await settle();
  expect(opens).toHaveLength(2);
  expect(sentSources()).toEqual([...SWITCH_TO_FILE_CALLS, ["mic.switch", "stream"]]);
  expect(preview()?.mode).toBe("browser");
  expect(primary()).toBe("Disable");
  expect(sessionLog).toEqual(["start", "stop", "start"]);
});

test("a pick of Browser microphone after a refused switch to a file with no status read connects the tab again", async () => {
  await mount(IDLE);
  await pickBrowser();
  await click("aria-label", "Enable");
  status = null;
  failingActions.push("mic.switch");
  await pickFile("broken.wav");
  // Wait for the status reads that the tool tries again, 200 ms apart.
  await Bun.sleep(450);
  await settle();
  // No read showed the stream, so the tool stopped this tab's capture.
  expect(sessionLog).toEqual(["start", "stop"]);
  expect(banners("error")).toEqual(["could not open audio file"]);

  await pickBrowser();
  expect(opens).toHaveLength(2);
  expect(sentSources()).toEqual([...SWITCH_TO_FILE_CALLS, ["mic.switch", "stream"]]);
  expect(sessionLog).toEqual(["start", "stop", "start"]);
});

// One operation at a time. A change that the user makes during an action waits for its reply.
// @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 12: one operation at a time, and the states of the panel
function gate(action: string) {
  let release!: () => void;
  actionGates.set(
    action,
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  return () => release();
}
const sentTargets = () => calls.map((call) => call.params.target ?? call.params.source);

test("a track that ends during a switch from a file to the browser microphone leaves Clear with the panel only", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  await pollStatus({ ...PLAYING, loop: false });
  const release = gate("mic.switch");
  await pickBrowser();
  const sent = [
    ["mic.enable", "file"],
    ["mic.switch", "stream"],
  ];
  expect(sentSources()).toEqual(sent);

  // The capture is ready, and the reply to the switch has not come.
  opens[0]!.onError("The microphone stopped.", "track-ended");
  await settle();
  expect(primary()).toBe("Enable");
  expect(banners("error")).toEqual(["The microphone stopped."]);
  expect(find("aria-label", "Choose microphone source")?.disabled).toBe(false);
  release();
  await settle();

  // The switch can have landed, and another session can have the source since then.
  await click("aria-label", "Clear source");
  expect(sentSources()).toEqual(sent);
  expect(preview()?.mode).toBe("silence");
  expect(audioStops).toEqual([UDID]);

  await pollStatus({ alive: true, source: "stream", connected: false });
  expect(preview()?.mode).toBe("browser");
  expect(primary()).toBe("Disable");
  expect(sentSources()).toEqual(sent);
});

test("a track that ends during Enable of the browser microphone on an ended file leaves Clear with the panel only", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  await pollStatus({ ...PLAYING, loop: false });
  await pollStatus(ENDED);
  await pickBrowser();
  const release = gate("mic.enable");
  await click("aria-label", "Enable");
  const sent = [
    ["mic.enable", "file"],
    ["mic.enable", "stream"],
  ];
  expect(sentSources()).toEqual(sent);

  opens[0]!.onError("The microphone stopped.", "track-ended");
  await settle();
  release();
  await settle();
  expect(primary()).toBe("Enable");

  await click("aria-label", "Clear source");
  expect(sentSources()).toEqual(sent);
  expect(preview()?.mode).toBe("silence");
});

test("a second file dropped during a switch from the browser microphone keeps the capture until the first switch has its reply", async () => {
  await mount(IDLE);
  await pickBrowser();
  await click("aria-label", "Enable");
  const release = gate("mic.switch");
  await pickFile("first.wav");
  await pickFile("second.wav");
  // The second file waits. The capture still feeds the helper, which has not committed a file.
  expect(sentTargets()).toEqual(["stream", "/tmp/first.wav"]);
  expect(sessionLog).toEqual(["start"]);
  expect(preview()).toMatchObject({ mode: "file", fileName: "second.wav" });
  expect(find("aria-label", "Choose microphone source")?.disabled).toBe(true);

  release();
  await settle();
  expect(sentTargets()).toEqual(["stream", "/tmp/first.wav", "/tmp/second.wav"]);
  expect(sessionLog).toEqual(["start", "stop"]);
  expect(preview()).toMatchObject({ mode: "file", fileName: "second.wav" });
  expect(primary()).toBe("Disable");
  expect(pill()).toBe("armed");
  expect(banners("error")).toEqual([]);
  expect(audioStops).toEqual([]);
});

test("two refused files during a switch from the browser microphone keep its capture", async () => {
  await mount(IDLE);
  await pickBrowser();
  await click("aria-label", "Enable");
  status = STREAM;
  failingActions.push("mic.switch", "mic.switch");
  const release = gate("mic.switch");
  await pickFile("broken1.wav");
  await pickFile("broken2.wav");
  release();
  await settle();
  expect(sentTargets()).toEqual(["stream", "/tmp/broken1.wav", "/tmp/broken2.wav"]);
  expect(sessionLog).toEqual(["start"]);
  expect(heldMic?.udid).toBe(UDID);
  expect(preview()).toMatchObject({ mode: "browser", micName: "Test microphone" });
  expect(primary()).toBe("Disable");
  expect(banners("error")).toEqual(["could not open audio file"]);
});

test("a second file dropped after the outgoing track ended does not hide that failure when the first file is refused", async () => {
  await mount(IDLE);
  await pickBrowser();
  await click("aria-label", "Enable");
  const { abort } = leavingSession();
  status = { alive: true, source: "stream", connected: false };
  failingActions.push("mic.switch");
  const release = gate("mic.switch");
  await pickFile("broken1.wav");
  reportBrowserMicFailure(UDID, abort, "The microphone stopped.", "track-ended");
  await settle();
  await pickFile("broken2.wav");
  expect(banners("error")).toEqual([]);
  expect(sessionLog).toEqual(["start"]);

  release();
  await settle();
  // The helper kept the stream and this tab has no capture for it. The feed ended, so the second
  // file is a source that the user picked with nothing enabled: it waits for Enable.
  expect(sentTargets()).toEqual(["stream", "/tmp/broken1.wav"]);
  expect(banners("error")).toEqual(["The microphone stopped."]);
  expect(primary()).toBe("Enable");
  expect(pill()).toBe("disconnected");
  expect(sessionLog).toEqual(["start", "stop"]);
  expect(preview()).toMatchObject({ mode: "file", fileName: "broken2.wav" });
  expect(find("aria-label", "Choose microphone source")?.disabled).toBe(false);
});

test("a refused first file does not stop the second file that the user dropped during the switch", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  status = { ...PLAYING, loop: false };
  failingActions.push("mic.switch");
  const release = gate("mic.switch");
  await pickFile("broken.wav");
  await pickFile("good.wav");
  expect(sentTargets()).toEqual(["/tmp/speech.wav", "/tmp/broken.wav"]);

  release();
  await settle();
  expect(sentTargets()).toEqual(["/tmp/speech.wav", "/tmp/broken.wav", "/tmp/good.wav"]);
  expect(preview()).toMatchObject({ mode: "file", fileName: "good.wav" });
  expect(primary()).toBe("Disable");
  expect(banners("error")).toEqual([]);
});

test("a file dropped while Enable of the browser microphone is in flight replaces the stream after it lands", async () => {
  await mount(IDLE);
  await pickBrowser();
  const release = gate("mic.enable");
  await click("aria-label", "Enable");
  await pickFile("speech.wav");
  expect(sentSources()).toEqual([["mic.enable", "stream"]]);
  expect(sessionLog).toEqual([]);

  release();
  await settle();
  expect(sentSources()).toEqual([
    ["mic.enable", "stream"],
    ["mic.switch", "file"],
  ]);
  expect(sessionLog).toEqual(["start", "stop"]);
  expect(audioStops).toEqual([]);
  expect(preview()).toMatchObject({ mode: "file", fileName: "speech.wav" });
  expect(primary()).toBe("Disable");
  expect(pill()).toBe("armed");
});

test("a picked file ends the microphone prompt at once and waits for Enable", async () => {
  await mount(IDLE);
  let complete!: (session: TestSession) => void;
  openMic = () =>
    new Promise((resolve) => {
      complete = resolve;
    });
  await pickBrowser();
  await click("aria-label", "Enable");
  expect(primary()).toBe("Cancel");

  let finishUpload!: (path: string) => void;
  uploadImpl = () =>
    new Promise<string>((resolve) => {
      finishUpload = resolve;
    });
  const input = find("type", "file")!;
  const file = new File([new Uint8Array([1, 2])], "slow.wav", { type: "audio/wav" });
  const upload = (input.onChange as (event: unknown) => Promise<void>)({
    currentTarget: { files: [file], value: "slow.wav" },
  });
  await settle();
  // The request ends before the upload does: its Enable cannot land with the file on its way.
  expect(opens[0]!.signal.aborted).toBe(true);
  expect(primary()).toBe("Enable");

  complete({ label: "Late microphone", start() {}, stop: () => sessionLog.push("stop") });
  finishUpload("/tmp/slow.wav");
  await upload;
  await settle();
  expect(sessionLog).toEqual(["stop"]);
  expect(preview()).toMatchObject({ mode: "file", fileName: "slow.wav" });
  expect(primary()).toBe("Enable");
  expect(calls).toEqual([]);
});

test("a second pick of Browser microphone while its Enable is in flight asks for nothing new", async () => {
  await mount(IDLE);
  await pickBrowser();
  await click("aria-label", "Choose microphone source");
  const release = gate("mic.enable");
  await click("aria-label", "Enable");
  await click("children", "Browser microphone");
  expect(opens).toHaveLength(1);

  release();
  await settle();
  expect(opens).toHaveLength(1);
  expect(sentSources()).toEqual([["mic.enable", "stream"]]);
  expect(sessionLog).toEqual(["start"]);
  expect(primary()).toBe("Disable");
});

test("Disable during a switch from the browser microphone stops the capture at once", async () => {
  await mount(IDLE);
  await pickBrowser();
  await click("aria-label", "Enable");
  const release = gate("mic.switch");
  await pickFile("speech.wav");
  await click("aria-label", "Disable");
  expect(sessionLog).toEqual(["start", "stop"]);
  // `mic.disable` goes out after the switch that is in flight.
  expect(calls.map((call) => call.action)).toEqual(["mic.enable", "mic.switch"]);

  release();
  await settle();
  expect(calls.map((call) => call.action)).toEqual(["mic.enable", "mic.switch", "mic.disable"]);
  expect(primary()).toBe("Enable");
  expect(pill()).toBe("ready");
  expect(banners("error")).toEqual([]);
  expect(find("aria-label", "Choose microphone source")?.disabled).toBe(false);
});

test("Disable during the upload of a replacement file stops the live feed, and the upload does not start it again", async () => {
  await mount(IDLE);
  await pickBrowser();
  await click("aria-label", "Enable");
  let resolveUpload!: (path: string) => void;
  uploadImpl = (file, prefix, ext) => {
    uploads.push({ name: file.name, prefix, ext });
    return new Promise<string>((resolve) => {
      resolveUpload = resolve;
    });
  };
  const input = find("type", "file")!;
  const file = new File([new Uint8Array([1, 2])], "replacement.wav", { type: "audio/wav" });
  const upload = (input.onChange as (event: unknown) => Promise<void>)({
    currentTarget: { files: [file], value: "replacement.wav" },
  });
  await settle();
  expect(preview()?.mode).toBe("uploading");
  // The live feed goes on during the upload, and the viewer can still stop it.
  expect(primary()).toBe("Disable");
  await click("aria-label", "Disable");
  expect(sessionLog).toEqual(["start", "stop"]);
  expect(heldMic).toBeNull();
  expect(calls.map((call) => call.action)).toEqual(["mic.enable", "mic.disable"]);

  resolveUpload("/tmp/replacement.wav");
  await upload;
  await settle();
  // The file waits in the panel for Enable: no switch, and no capture.
  expect(calls.map((call) => call.action)).toEqual(["mic.enable", "mic.disable"]);
  expect(sessionLog).toEqual(["start", "stop"]);
  expect(preview()).toMatchObject({ mode: "file", fileName: "replacement.wav" });
  expect(primary()).toBe("Enable");
  expect(banners("error")).toEqual([]);
});

const ENDED_ELSEWHERE = { ...ENDED, arg: "/tmp/other.wav" };

test("Clear on an ended file that this panel did not apply changes only the panel, and polls keep it cleared", async () => {
  await mount(ENDED_ELSEWHERE);
  expect(preview()).toMatchObject({ mode: "file", fileName: "other.wav" });
  expect(primary()).toBe("Enable");

  await click("aria-label", "Clear source");
  expect(calls).toEqual([]);
  expect(preview()?.mode).toBe("silence");
  await pollStatus(ENDED_ELSEWHERE);
  await pollStatus(ENDED_ELSEWHERE);
  expect(preview()?.mode).toBe("silence");
  expect(calls).toEqual([]);

  // Another session plays the file again: the panel shows the feed.
  await pollStatus({ ...ENDED_ELSEWHERE, playbackState: "playing", connected: true });
  expect(preview()).toMatchObject({ mode: "file", fileName: "other.wav" });
  expect(primary()).toBe("Disable");
  expect(calls).toEqual([]);
});

test("Clear after an action of this panel changes only the panel until a status read shows the ended file again", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  await pollStatus({ ...PLAYING, loop: false });
  await pollStatus(ENDED);
  failingActions.push("mic.enable");
  await click("aria-label", "Enable");
  expect(banners("error")).toEqual(["could not open audio file"]);
  // No status read came after the refused Enable, so the last one is not current.
  await click("aria-label", "Clear source");
  expect(calls.map((call) => call.action)).toEqual(["mic.enable", "mic.enable"]);
  expect(preview()?.mode).toBe("silence");

  await pollStatus(ENDED);
  expect(preview()?.mode).toBe("silence");
  expect(calls.map((call) => call.action)).toEqual(["mic.enable", "mic.enable"]);
});

test("Disable during the permission prompt of a hot switch keeps Clear disabled until the helper stops", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  let complete!: (session: TestSession) => void;
  openMic = () =>
    new Promise((resolve) => {
      complete = resolve;
    });
  await pickBrowser();
  // The prompt is open and the file is still the feed, so the primary button is Disable.
  expect(opens).toHaveLength(1);
  expect(primary()).toBe("Disable");
  expect(find("aria-label", "Clear source")?.disabled).toBe(false);

  let release!: () => void;
  actionGates.set(
    "mic.disable",
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  await click("aria-label", "Disable");
  expect(opens[0]!.signal.aborted).toBe(true);
  // A Clear now would queue a switch to silence behind mic.disable, for a helper that is gone.
  expect(find("aria-label", "Clear source")?.disabled).toBe(true);

  release();
  await settle();
  complete({
    label: "Late microphone",
    start() {
      sessionLog.push("start");
    },
    stop() {
      sessionLog.push("stop");
    },
  });
  await settle();
  expect(sessionLog).toEqual(["stop"]);
  expect(calls.map((call) => call.action)).toEqual(["mic.enable", "mic.disable"]);
  expect(banners("error")).toEqual([]);
  expect(primary()).toBe("Enable");
  expect(find("aria-label", "Clear source")?.disabled).toBe(false);
});

test("picking Browser microphone clears the messages of the file source", async () => {
  await mount(IDLE);
  await pickFile("photo.png", "image/png");
  expect(banners("error")).toEqual(["Unsupported file type: image/png"]);
  await pickBrowser();
  expect(banners("error")).toEqual([]);
  expect(preview()?.mode).toBe("browser");

  await click("aria-label", "Clear source");
  const input = find("type", "file")!;
  const large = { name: "long.wav", type: "audio/wav", size: 200 * 1024 * 1024 };
  await (input.onChange as (event: unknown) => Promise<void>)({
    currentTarget: { files: [large], value: "long.wav" },
  });
  await settle();
  expect(banners("warning")).toEqual(["Large audio file (>100 MB) — the upload may take a while"]);
  await pickBrowser();
  expect(banners("warning")).toEqual([]);
  expect(calls).toEqual([]);
});

test("the clear icon stays readable when disabled, and a disabled Source button does not look clickable", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  const clear = String(find("aria-label", "Clear source")!.className).split(" ");
  expect(clear).toContain("text-white/80");
  expect(clear).toContain("disabled:opacity-50");
  expect(clear).toContain("disabled:cursor-not-allowed");
  expect(clear.filter((name) => name.startsWith("hover:"))).toEqual([]);

  const sourceButton = String(find("aria-label", "Choose microphone source")!.className).split(" ");
  expect(sourceButton).toContain("disabled:opacity-50");
  expect(sourceButton).toContain("disabled:cursor-not-allowed");
  expect(sourceButton.filter((name) => name.startsWith("hover:"))).toEqual([]);
  expect(sourceButton.filter((name) => name.startsWith("enabled:hover:")).length).toBe(3);
});

test("the armed text does not promise the beginning of the file for a recording", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  expect(pill()).toBe("armed");
  const text = findAll(tree, (props) => typeof props.children === "string")
    .map((props) => props.children as string)
    .filter((children) => children.includes("an app records"));
  expect(text).toEqual(["Plays when an app records. Play now restarts from the beginning."]);
});

test("a disabled primary button does not look clickable", async () => {
  await mount(IDLE);
  const enable = String(find("aria-label", "Enable")!.className).split(" ");
  expect(enable).toContain("disabled:opacity-50");
  expect(enable).toContain("disabled:cursor-not-allowed");

  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  const disable = String(find("aria-label", "Disable")!.className).split(" ");
  expect(disable).toContain("disabled:opacity-50");
  expect(disable).toContain("disabled:cursor-not-allowed");
});

test("the panel says that the feed is for user apps, not for all apps", async () => {
  // The capability has the scope userApps: Safari and system apps do not get the feed.
  const texts = () =>
    findAll(tree, (props) => typeof props.children === "string" || typeof props.title === "string")
      .flatMap((props) => [props.children, props.title])
      .filter((text): text is string => typeof text === "string");
  await mount(IDLE);
  expect(texts()).toContain(
    "Choose an audio file or this browser’s microphone, then enable it for user apps.",
  );
  expect(find("aria-label", "Enable")!.title).toBe(
    "Enable the selected microphone feed for user apps",
  );
  expect(texts().filter((text) => text.includes("all apps"))).toEqual([]);

  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  expect(find("aria-label", "Disable")!.title).toBe("Stop the microphone feed in user apps");
  expect(texts().filter((text) => text.includes("all apps"))).toEqual([]);
});

// PR #697, fourth review.
// @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 12: a change during an action that enables a feed waits for it
async function endedOwnFile() {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  await pollStatus({ ...PLAYING, loop: false });
  await pollStatus(ENDED);
  expect(primary()).toBe("Enable");
}
const sentFiles = () => calls.map((call) => [call.action, call.params.target]);
const waitingText = () => findAll(tree, (props) => "data-mic-change-waits" in props);
// The text of the primary button.
const primaryText = () =>
  findAll(
    tree,
    (props) =>
      typeof props.children === "string" &&
      ["Enable", "Enabling…", "Disable", "Disabling…", "Cancel"].includes(props.children),
  ).map((props) => props.children);
// A file whose upload ends when the test says so.
function slowFile(name: string) {
  let finish!: (path: string) => void;
  uploadImpl = () =>
    new Promise<string>((resolve) => {
      finish = resolve;
    });
  const input = find("type", "file")!;
  const file = new File([new Uint8Array([1, 2])], name, { type: "audio/wav" });
  const upload = (input.onChange as (event: unknown) => Promise<void>)({
    currentTarget: { files: [file], value: name },
  });
  return async () => {
    finish(`/tmp/${name}`);
    await upload;
    await settle();
  };
}
// The viewer closes the Tools panel and opens it again. The page, its socket and its commands stay.
async function reopenPanel(next: unknown) {
  for (const cleanup of cleanups.splice(0)) cleanup();
  await flush();
  slots.length = 0;
  await mount(next);
}

test("a file dropped during Replay of an ended file becomes the feed when the replay lands", async () => {
  await endedOwnFile();
  const release = gate("mic.play");
  await click("aria-label", "Replay");
  expect(primaryText()).toEqual(["Enabling…"]);
  await pickFile("next.wav");
  expect(preview()).toMatchObject({ mode: "file", fileName: "next.wav" });
  expect(waitingText()).toHaveLength(1);
  expect(sentFiles()).toEqual([
    ["mic.enable", "/tmp/speech.wav"],
    ["mic.play", undefined],
  ]);

  release();
  await settle();
  // The replay enabled the feed, and the file that the user dropped meanwhile replaces it.
  expect(sentFiles()).toEqual([
    ["mic.enable", "/tmp/speech.wav"],
    ["mic.play", undefined],
    ["mic.switch", "/tmp/next.wav"],
  ]);
  expect(preview()).toMatchObject({ mode: "file", fileName: "next.wav" });
  expect(primary()).toBe("Disable");
  expect(waitingText()).toHaveLength(0);
});

test("a file whose upload ends after the reply to Replay becomes the feed", async () => {
  await endedOwnFile();
  const release = gate("mic.play");
  await click("aria-label", "Replay");
  const finishUpload = slowFile("next.wav");
  await settle();
  release();
  await settle();
  expect(primary()).toBe("Disable");
  await finishUpload();
  expect(sentFiles().at(-1)).toEqual(["mic.switch", "/tmp/next.wav"]);
  expect(preview()).toMatchObject({ mode: "file", fileName: "next.wav" });
});

test("a file dropped during a refused Replay waits for Enable", async () => {
  await endedOwnFile();
  failingActions.push("mic.play");
  failureStderr = "could not play the audio file";
  const release = gate("mic.play");
  await click("aria-label", "Replay");
  await pickFile("next.wav");
  release();
  await settle();
  // The replay enabled nothing, so no file replaces a feed.
  expect(primary()).toBe("Enable");
  expect(banners("error")).toEqual(["could not play the audio file"]);
  expect(preview()).toMatchObject({ mode: "file", fileName: "next.wav" });
  expect(calls.map((call) => call.action)).toEqual(["mic.enable", "mic.play"]);
});

test("a file whose upload ends after a refused Replay does not replace the feed of another session", async () => {
  await endedOwnFile();
  failingActions.push("mic.play");
  const release = gate("mic.play");
  await click("aria-label", "Replay");
  const finishUpload = slowFile("slow.wav");
  await settle();
  release();
  await settle();
  expect(primary()).toBe("Enable");

  // Another session plays the ended file again before the upload ends.
  await pollStatus({ ...PLAYING, loop: false });
  expect(primary()).toBe("Disable");
  await finishUpload();
  // The replay of this panel enabled nothing, so its file waits for Enable.
  expect(calls.map((call) => call.action)).toEqual(["mic.enable", "mic.play"]);
});

test("a pick of Browser microphone during Enable of an ended file of the CLI replaces the feed when it lands", async () => {
  await mount({
    alive: true,
    source: "file",
    playbackState: "ended",
    arg: "external-clip.wav",
    loop: false,
    connected: false,
  });
  await click("aria-label", "Choose microphone source");
  const release = gate("mic.play");
  await click("aria-label", "Enable");
  expect(calls.map((call) => call.action)).toEqual(["mic.play"]);
  // Enable for a file of the CLI plays it again. The button says that the feed is on its way.
  expect(primaryText()).toEqual(["Enabling…"]);
  await click("children", "Browser microphone");
  expect(preview()?.mode).toBe("browser");
  expect(opens).toEqual([]);

  release();
  await settle();
  expect(opens).toHaveLength(1);
  expect(sentSources()).toEqual([
    ["mic.play", undefined],
    ["mic.switch", "stream"],
  ]);
  expect(sessionLog).toEqual(["start"]);
  expect(preview()?.mode).toBe("browser");
  expect(primary()).toBe("Disable");
});

// @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 12: the commands go out in the order of the events (I6)
test("the Tools panel closes and opens during Enable of the browser microphone: the stop of the audio goes out before the next Enable", async () => {
  await mount(IDLE);
  await pickBrowser();
  const release = gate("mic.enable");
  await click("aria-label", "Enable");
  expect(wire).toEqual(["mic.enable"]);

  await reopenPanel(IDLE);
  await pickBrowser();
  await click("aria-label", "Enable");
  expect(opens).toHaveLength(2);
  // The first Enable can still land, and its claim has no capture. The stop of the audio ends
  // that claim. The second Enable waits for both: a stop after it would end its claim.
  expect(wire).toEqual(["mic.enable"]);

  release();
  await settle();
  expect(wire).toEqual(["mic.enable", "stop of the audio", "mic.enable"]);
  expect(sessionLog).toEqual(["stop", "start"]);
  expect(primary()).toBe("Disable");
  expect(banners("error")).toEqual([]);
});

test("a Disable that waits when the Tools panel closes goes out before the commands of the panel that opens", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  await pollStatus({ ...PLAYING, loop: false });
  const release = gate("mic.switch");
  await pickFile("next.wav");
  await click("aria-label", "Disable");
  expect(wire).toEqual(["mic.enable", "mic.switch"]);

  await reopenPanel({ ...PLAYING, loop: false });
  await click("aria-label", "Replay");
  expect(wire).toEqual(["mic.enable", "mic.switch"]);

  release();
  await settle();
  expect(wire).toEqual(["mic.enable", "mic.switch", "mic.disable", "mic.play"]);
});

test("a file whose upload ends after a refused Enable does not replace the feed of another session", async () => {
  await endedOwnFile();
  failingActions.push("mic.enable");
  const release = gate("mic.enable");
  await click("aria-label", "Enable");
  const finishUpload = slowFile("slow.wav");
  await settle();
  release();
  await settle();
  expect(primary()).toBe("Enable");
  expect(banners("error")).toEqual(["could not open audio file"]);

  // Another session plays the ended file again before the upload ends.
  await pollStatus({ ...PLAYING, loop: false });
  expect(primary()).toBe("Disable");
  await finishUpload();
  // The Enable of this panel enabled nothing, so its file waits for Enable.
  expect(calls.map((call) => call.action)).toEqual(["mic.enable", "mic.enable"]);
  await pollStatus({ ...PLAYING, loop: false });
  expect(preview()).toMatchObject({ mode: "file", fileName: "speech.wav" });
});

test("after a refused switch with no status read, the tool does not know the helper's source", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  await pollStatus({ ...PLAYING, loop: false });
  failingActions.push("mic.switch");
  status = null;
  const toggleLoop = async () => {
    render();
    (loopButton().onClick as () => void)();
    await settle();
  };
  await toggleLoop();
  expect(banners("error")).toEqual(["could not open audio file"]);
  // The earlier setting is not a source that the helper confirmed, so the tool applies it.
  await toggleLoop();
  expect(calls.map((call) => [call.action, call.params.loop])).toEqual([
    ["mic.enable", false],
    ["mic.switch", true],
    ["mic.switch", false],
  ]);
});

test("the error of a refused switch stays while the change that waited asks for the microphone", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  await pollStatus({ ...PLAYING, loop: false });
  await click("aria-label", "Choose microphone source");
  failingActions.push("mic.switch");
  const release = gate("mic.switch");
  await pickFile("broken.wav");
  expect(waitingText()).toHaveLength(0);
  await click("children", "Browser microphone");
  // The pick waits for the switch in flight, and the panel says so.
  expect(preview()?.mode).toBe("browser");
  expect(waitingText()).toHaveLength(1);
  expect(opens).toEqual([]);

  let complete!: (session: TestSession) => void;
  openMic = () =>
    new Promise((resolve) => {
      complete = resolve;
    });
  status = { ...PLAYING, loop: false };
  release();
  await settle();
  expect(opens).toHaveLength(1);
  expect(waitingText()).toHaveLength(0);
  expect(banners("error")).toEqual(["could not open audio file"]);

  complete({ label: "Test microphone", start() {}, stop() {} });
  await settle();
  expect(sentSources().at(-1)).toEqual(["mic.switch", "stream"]);
  expect(primary()).toBe("Disable");
  expect(banners("error")).toEqual([]);
});

test("Enable with no source during a Clear asks for a source and does not wait", async () => {
  await endedOwnFile();
  failingActions.push("mic.switch");
  failureStderr = "mic helper timed out";
  const release = gate("mic.switch");
  await click("aria-label", "Clear source");
  expect(sentSources().at(-1)).toEqual(["mic.switch", "silence"]);
  await click("aria-label", "Enable");
  expect(waitingText()).toHaveLength(0);
  expect(banners("warning")).toEqual([
    "Choose an audio file or Browser microphone, then click Enable.",
  ]);

  // The Clear is refused, and another session enabled a file meanwhile.
  status = { ...ARMED, arg: "/tmp/other.wav" };
  release();
  await settle();
  // A waiting Enable for no source would be a switch to silence here, with no Clear.
  expect(sentSources()).toEqual([
    ["mic.enable", "file"],
    ["mic.switch", "silence"],
  ]);
  expect(preview()).toMatchObject({ mode: "file", fileName: "other.wav" });
  expect(primary()).toBe("Disable");
});

// PR #697, fifth review.
// @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 12: a command with no reply ends the socket
const TIMED_OUT = [MIC_COMMAND_TIMED_OUT];

test("a command with no reply ends at its time limit: the page ends the socket, the panel reads the status, and the next command goes out", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  gate("mic.enable");
  await click("aria-label", "Enable");
  expect(primaryText()).toEqual(["Enabling…"]);
  expect(limits.map((limit) => limit.ms)).toEqual([MIC_COMMAND_TIMEOUT_MS]);
  // A status poll changes nothing while the command is in flight.
  await pollStatus({ ...ARMED, loop: false });
  expect(primaryText()).toEqual(["Enabling…"]);

  // The server ran the command, and its reply never came.
  status = { ...ARMED, loop: false };
  const reads = fetched.length;
  expireLimit();
  await settle();
  expect(socketResets).toBe(1);
  expect(wire).toEqual(["mic.enable", "socket reset"]);
  expect(banners("error")).toEqual(TIMED_OUT);
  // The panel reads the status at once, with no wait for the next poll.
  expect(fetched).toHaveLength(reads + 1);
  expect(primary()).toBe("Disable");
  expect(preview()).toMatchObject({ mode: "file", fileName: "speech.wav" });

  actionGates.clear();
  await click("aria-label", "Disable");
  expect(wire).toEqual(["mic.enable", "socket reset", "mic.disable"]);
  expect(primary()).toBe("Enable");
});

test("after a command with no reply, the tool does not know the helper's source: Clear changes only the panel", async () => {
  await endedOwnFile();
  gate("mic.play");
  await click("aria-label", "Replay");
  expireLimit();
  await settle();
  expect(banners("error")).toEqual(TIMED_OUT);
  expect(primary()).toBe("Enable");

  // The read after the limit shows the ended file. It can be the file of another session now.
  await click("aria-label", "Clear source");
  expect(sentSources()).toEqual([
    ["mic.enable", "file"],
    ["mic.play", undefined],
  ]);
  expect(preview()?.mode).toBe("silence");
});

test("a tool that opens after a command with no reply is not held: its command goes out at the limit of that command", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  gate("mic.enable");
  await click("aria-label", "Enable");

  await reopenPanel(IDLE);
  actionGates.clear();
  await pickFile("next.wav");
  await click("aria-label", "Enable");
  // The command of the new tool waits for its turn, and its limit did not start.
  expect(sentFiles()).toEqual([["mic.enable", "/tmp/speech.wav"]]);
  expect(limits).toHaveLength(1);
  expect(primaryText()).toEqual(["Enabling…"]);

  expireLimit(0);
  await settle();
  expect(wire).toEqual(["mic.enable", "socket reset", "mic.enable"]);
  expect(sentFiles().at(-1)).toEqual(["mic.enable", "/tmp/next.wav"]);
  expect(limits).toHaveLength(2);
  expect(primary()).toBe("Disable");
  // The command with no reply was the one of the tool that closed.
  expect(banners("error")).toEqual([]);
});

test("no reply to Enable of the browser microphone after the Tools panel closed: the socket ends before the stop of the audio", async () => {
  await mount(IDLE);
  await pickBrowser();
  gate("mic.enable");
  await click("aria-label", "Enable");
  for (const cleanup of cleanups.splice(0)) cleanup();
  await flush();
  expect(wire).toEqual(["mic.enable"]);

  // The server can still run the selection. On the same socket, the stop of the audio would come
  // before the claim of that selection, and the claim would stay with no capture.
  expireLimit();
  await flush();
  expect(wire).toEqual(["mic.enable", "socket reset", "stop of the audio"]);
});

test("no reply to a switch from the browser microphone to a file: the capture stops with the socket, and the panel reads the status", async () => {
  await mount(IDLE);
  await pickBrowser();
  await click("aria-label", "Enable");
  expect(sessionLog).toEqual(["start"]);
  const { abort } = leavingSession();
  gate("mic.switch");
  await pickFile("speech.wav");
  expect(sentSources().at(-1)).toEqual(["mic.switch", "file"]);
  expect(sessionLog).toEqual(["start"]);

  // The capture hears of the closed socket, as each sender on it does.
  onSocketReset = () =>
    reportBrowserMicFailure(UDID, abort, "The preview connection closed.", "disconnected");
  status = STREAM;
  const reads = fetched.length;
  expireLimit();
  await settle();
  expect(socketResets).toBe(1);
  expect(sessionLog).toEqual(["start", "stop"]);
  expect(banners("error")).toEqual(["The preview connection closed."]);
  expect(fetched).toHaveLength(reads + 1);
  // The helper kept the stream, and this tab does not feed it.
  expect(preview()?.mode).toBe("browser");
  expect(primary()).toBe("Disable");
  expect(banners("warning")).toEqual([
    "This tab is not sending microphone audio. Pick Browser microphone to connect it.",
  ]);
});

// @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 12: a file takes the place of a change that waits
test("a file dropped while a pick of Browser microphone waits takes its place: no microphone request during the upload", async () => {
  await endedOwnFile();
  await click("aria-label", "Choose microphone source");
  const release = gate("mic.play");
  await click("aria-label", "Replay");
  await click("children", "Browser microphone");
  expect(waitingText()).toHaveLength(1);
  const finishUpload = slowFile("next.wav");
  await settle();
  expect(waitingText()).toHaveLength(0);

  release();
  await settle();
  expect(opens).toHaveLength(0);
  expect(preview()?.mode).toBe("uploading");

  // A poll during the upload shows the replay, and keeps the file that is in upload.
  await pollStatus({ ...PLAYING, loop: false });
  expect(primary()).toBe("Disable");
  expect(preview()?.mode).toBe("uploading");

  await finishUpload();
  expect(opens).toHaveLength(0);
  expect(sentFiles().at(-1)).toEqual(["mic.switch", "/tmp/next.wav"]);
  expect(preview()).toMatchObject({ mode: "file", fileName: "next.wav" });
});

test("a file dropped at the microphone prompt of a hot switch becomes the feed, also when a poll lands during its upload", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  await pollStatus({ ...PLAYING, loop: false });
  openMic = () => new Promise<TestSession>(() => {});
  await pickBrowser();
  expect(opens).toHaveLength(1);
  const finishUpload = slowFile("next.wav");
  await settle();
  expect(opens[0]!.signal.aborted).toBe(true);

  // Before, this poll put the helper's file in the panel, and the result of the upload was dropped.
  await pollStatus({ ...PLAYING, loop: false });
  expect(preview()?.mode).toBe("uploading");
  await finishUpload();
  expect(sentFiles().at(-1)).toEqual(["mic.switch", "/tmp/next.wav"]);
  expect(preview()).toMatchObject({ mode: "file", fileName: "next.wav" });
});

test("a refused switch during an upload keeps the file that is in upload", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  await pollStatus({ ...PLAYING, loop: false });
  failingActions.push("mic.switch");
  const release = gate("mic.switch");
  await click("aria-label", "Loop: off — tap to toggle");
  const finishUpload = slowFile("next.wav");
  await settle();

  status = { ...PLAYING, loop: false };
  release();
  await settle();
  expect(banners("error")).toEqual(["could not open audio file"]);
  expect(preview()?.mode).toBe("uploading");
  await finishUpload();
  expect(sentFiles().at(-1)).toEqual(["mic.switch", "/tmp/next.wav"]);
});

test("a failed upload of a file that took the place of a waiting pick: the pick does not come back, and the panel reads the status", async () => {
  await endedOwnFile();
  await click("aria-label", "Choose microphone source");
  const release = gate("mic.play");
  await click("aria-label", "Replay");
  await click("children", "Browser microphone");
  let failUpload!: (error: Error) => void;
  uploadImpl = () =>
    new Promise<string>((_, reject) => {
      failUpload = reject;
    });
  const input = find("type", "file")!;
  const file = new File([new Uint8Array([1, 2])], "next.wav", { type: "audio/wav" });
  const upload = (input.onChange as (event: unknown) => Promise<void>)({
    currentTarget: { files: [file], value: "next.wav" },
  });
  await settle();
  failUpload(new Error("Upload failed"));
  await upload;
  await settle();
  expect(banners("error")).toEqual(["Upload failed"]);

  // The replay lands. The panel reads the status at once and shows the file that plays.
  status = { ...PLAYING, loop: false };
  const reads = fetched.length;
  release();
  await settle();
  expect(opens).toHaveLength(0);
  expect(fetched).toHaveLength(reads + 1);
  expect(primary()).toBe("Disable");
  expect(preview()).toMatchObject({ mode: "file", fileName: "speech.wav" });
});

// PR #697, sixth review. The viewer answered the microphone prompt, and the selection of the
// stream still waits in the queue of the page behind a command of an earlier tool.
// @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 12: a file takes the place of a change that waits
const streamSelections = () => sentSources().filter(([, source]) => source === "stream");

test("a file dropped while a granted Enable of the browser microphone waits for its turn takes its place: no selection of the stream goes out", async () => {
  // The earlier tool: its Enable of the browser microphone has no reply yet.
  await mount(IDLE);
  await pickBrowser();
  const release = gate("mic.enable");
  await click("aria-label", "Enable");
  expect(wire).toEqual(["mic.enable"]);

  await reopenPanel(IDLE);
  let grant!: (session: TestSession) => void;
  openMic = () =>
    new Promise((resolve) => {
      grant = resolve;
    });
  await pickBrowser();
  await click("aria-label", "Enable");
  expect(primary()).toBe("Cancel");
  sessionLog.length = 0;
  grant({
    label: "Test microphone",
    start: () => sessionLog.push("start"),
    stop: () => sessionLog.push("stop"),
  });
  await settle();
  // The viewer gave the microphone. The selection waits for the command of the earlier tool.
  expect(primaryText()).toEqual(["Enabling…"]);
  expect(opens).toHaveLength(2);
  expect(wire).toEqual(["mic.enable"]);

  const finishUpload = slowFile("next.wav");
  await settle();
  // The capture ends at the drop, not at the end of the upload.
  expect(opens[1]!.signal.aborted).toBe(true);
  expect(sessionLog).toEqual(["stop"]);
  expect(preview()?.mode).toBe("uploading");

  // The reply to the earlier command comes during the upload.
  release();
  await settle();
  expect(wire).toEqual(["mic.enable", "stop of the audio"]);
  expect(sessionLog).toEqual(["stop"]);
  expect(heldMic).toBeNull();

  await finishUpload();
  // That Enable sent nothing and enabled nothing, so the file waits for Enable.
  expect(streamSelections()).toEqual([["mic.enable", "stream"]]);
  expect(wire).toEqual(["mic.enable", "stop of the audio"]);
  expect(sessionLog).toEqual(["stop"]);
  expect(preview()).toMatchObject({ mode: "file", fileName: "next.wav" });
  expect(primary()).toBe("Enable");
  expect(banners("error")).toEqual([]);

  await click("aria-label", "Enable");
  expect(sentFiles().at(-1)).toEqual(["mic.enable", "/tmp/next.wav"]);
  expect(primary()).toBe("Disable");
});

test("a file dropped while a granted Enable of the browser microphone waits for the socket takes its place: no selection of the stream goes out", async () => {
  await mount(IDLE);
  let openSocket!: () => void;
  socketOpen = new Promise((resolve) => {
    openSocket = resolve;
  });
  await pickBrowser();
  await click("aria-label", "Enable");
  await settle();
  // The command has its turn, and the page waits for its socket.
  expect(primaryText()).toEqual(["Enabling…"]);
  expect(opens).toHaveLength(1);
  expect(wire).toEqual([]);

  const finishUpload = slowFile("next.wav");
  await settle();
  expect(opens[0]!.signal.aborted).toBe(true);
  expect(sessionLog).toEqual(["stop"]);

  openSocket();
  await settle();
  // The command found its operation ended when it was to go out.
  expect(streamSelections()).toEqual([]);
  expect(sessionLog).toEqual(["stop"]);
  expect(heldMic).toBeNull();

  await finishUpload();
  expect(streamSelections()).toEqual([]);
  expect(sessionLog).toEqual(["stop"]);
  expect(preview()).toMatchObject({ mode: "file", fileName: "next.wav" });
  expect(primary()).toBe("Enable");
  expect(banners("error")).toEqual([]);
});

test("a command whose time limit ends while the page waits for its socket is not sent, and the socket is not ended", async () => {
  await mount(IDLE);
  let openSocket!: () => void;
  socketOpen = new Promise((resolve) => {
    openSocket = resolve;
  });
  await pickBrowser();
  await click("aria-label", "Enable");
  await settle();
  expect(wire).toEqual([]);
  expireLimit();
  openSocket();
  await settle();
  expect(streamSelections()).toEqual([]);
  expect(socketResets).toBe(0);
  expect(sessionLog).not.toContain("start");
});

test("a file dropped while the page waits for its socket, with a time limit that ends in that wait, does not end the socket", async () => {
  await mount(IDLE);
  let openSocket!: () => void;
  socketOpen = new Promise((resolve) => {
    openSocket = resolve;
  });
  await pickBrowser();
  await click("aria-label", "Enable");
  await settle();
  const finishUpload = slowFile("next.wav");
  await settle();
  expireLimit();
  openSocket();
  await settle();
  expect(streamSelections()).toEqual([]);
  expect(socketResets).toBe(0);
  await finishUpload();
  expect(preview()).toMatchObject({ mode: "file", fileName: "next.wav" });
  expect(primary()).toBe("Enable");
  expect(banners("error")).toEqual([]);
});

test("a file dropped while a granted switch to the browser microphone waits for its turn becomes the feed, and no selection of the stream goes out", async () => {
  await mount(IDLE);
  await pickFile("speech.wav");
  await click("aria-label", "Enable");
  await pollStatus({ ...PLAYING, loop: false });
  // The earlier tool: its switch has no reply yet.
  const release = gate("mic.switch");
  await click("aria-label", "Loop: off — tap to toggle");
  expect(wire).toEqual(["mic.enable", "mic.switch"]);

  await reopenPanel({ ...PLAYING, loop: false });
  expect(primary()).toBe("Disable");
  await pickBrowser();
  // The viewer gave the microphone. The switch to it waits for the command of the earlier tool.
  expect(opens).toHaveLength(1);
  expect(opens[0]!.signal.aborted).toBe(false);
  expect(wire).toEqual(["mic.enable", "mic.switch"]);

  const finishUpload = slowFile("next.wav");
  await settle();
  expect(opens[0]!.signal.aborted).toBe(true);
  expect(sessionLog).toEqual(["stop"]);

  // The reply to the earlier command comes during the upload.
  release();
  await settle();
  expect(wire).toEqual(["mic.enable", "mic.switch"]);
  expect(preview()?.mode).toBe("uploading");

  await finishUpload();
  // A feed was enabled at the drop, so the file replaces it.
  expect(streamSelections()).toEqual([]);
  expect(sentFiles().at(-1)).toEqual(["mic.switch", "/tmp/next.wav"]);
  expect(wire).toEqual(["mic.enable", "mic.switch", "mic.switch"]);
  expect(sessionLog).toEqual(["stop"]);
  expect(heldMic).toBeNull();
  expect(preview()).toMatchObject({ mode: "file", fileName: "next.wav" });
  expect(primary()).toBe("Disable");
  expect(banners("error")).toEqual([]);
});

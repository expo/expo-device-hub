import { expect, mock, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import * as React from "react";

// A model-based test of MicTool. It runs seeded random sequences of user events, late replies and
// capture failures on one or two tabs that share one stand-in helper, and checks the invariants of
// the panel after every step.
// @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 12: the invariants I1 to I6
//
// Run one sequence with its trace: MIC_MODEL_SEED=<seed> bun test ./src/__tests__/fixtures/mic-model.child.ts
// MIC_MODEL_RUNS sets the number of sequences. MIC_MODEL_REPORT=1 prints each violation and does
// not fail. MIC_MODEL_SKIP=I3,I5 ignores those invariants.

const RUNS = Number(process.env.MIC_MODEL_RUNS ?? 2000);
const MAX_EVENTS = 15;
const ONLY_SEED = process.env.MIC_MODEL_SEED ? Number(process.env.MIC_MODEL_SEED) : null;
const REPORT = process.env.MIC_MODEL_REPORT === "1";
const SKIP = new Set((process.env.MIC_MODEL_SKIP ?? "").split(",").filter(Boolean));

const UDID = "AABBCCDD-2222-3333-4444-555555555555";
const TRACK_ENDED = "The microphone stopped.";
const CLAIM_ENDED = "This tab no longer sends audio.";
const DISCONNECTED = "The preview connection closed.";
const HOOK_ERROR = "The microphone hooks could not bind on this runtime.";

type FailureReason = "disconnected" | "claim-ended" | "track-ended";
type FailureListener = (
  udid: string,
  abort: AbortController,
  message: string,
  reason: FailureReason,
) => void;
type TestSession = { label: string; start(): void; stop(): void };
type OpenOptions = {
  udid: string;
  signal: AbortSignal;
  onError: (message: string, reason: FailureReason) => void;
};
type Capture = {
  tab: Tab;
  id: number;
  options: OpenOptions;
  started: boolean;
  stops: number;
  failed: FailureReason | null;
  api: TestSession;
};
type Open = {
  tab: Tab;
  options: OpenOptions;
  done: boolean;
  resolve(session: TestSession): void;
  reject(error: unknown): void;
};
type Result = { exitCode: number; stdout: string; stderr: string };
// What the tile of the panel shows.
type Shown = { mode: unknown; fileName: unknown; loop: unknown };
type Action = {
  tab: Tab;
  action: string;
  params: Record<string, unknown>;
  result: Result | null;
  settled: boolean;
  // The step of the event that caused this command.
  origin: number;
  // What the panel showed when the command went out.
  shown: Shown | null;
  // For `mic.play`: the helper had the file that the panel showed.
  playedShown: boolean;
  // The step in which the tab took the reply.
  replyStep: number;
  // For a selection of the stream: the capture that it is for.
  capture: Capture | null;
  // The tab gave up the operation of this command: Disable, a failure of its feed, a closed panel.
  abandoned: boolean;
  // The socket of the tab that the command went out on.
  socket: number;
  // The tab took the reply to this command.
  replied: boolean;
  // The reply to this command never comes.
  lost: boolean;
  // The server still has this command to run, and the tab gets no reply to it.
  late: boolean;
  // The time limit that the tool gave the command. Null when it gave none.
  limit: AbortController | null;
  resolve(result: Result): void;
  reject(error: unknown): void;
};
type Status = {
  alive: boolean;
  source?: string;
  playbackState?: string;
  arg?: string;
  loop?: boolean;
  connected?: boolean;
  error?: string;
  hookHealthError?: string;
};
type Fetch = { tab: Tab; snapshot: Status; sendsAtFetch: number; resolve(r: Response): void };
type Upload = {
  tab: Tab;
  name: string;
  // The viewer picked another source after this file, or closed the Tools panel.
  replaced: boolean;
  resolve(path: string): void;
  reject(e: unknown): void;
};
type Held = { udid: string; session: TestSession; abort: AbortController };
type EffectSlot = { deps: readonly unknown[]; cleanup?: () => void };
type Outgoing = {
  capture: Capture;
  action: Action;
  // Disable, a closed panel, a page hide or a closed connection ended the feed meanwhile.
  hard: boolean;
  failure: string | null;
  refused: boolean;
  settled: boolean;
  touched: boolean;
};
type Tab = {
  name: string;
  slots: unknown[];
  slot: number;
  effects: (() => void)[];
  tree: unknown;
  mounted: boolean;
  poll: (() => void) | undefined;
  pagehide: (() => void) | undefined;
  visibility: (() => void) | undefined;
  // The listener that closes the source menu at a press outside it.
  mousedown: ((event: unknown) => void) | undefined;
  // The page is not visible. The viewer can do nothing in it.
  hidden: boolean;
  held: Held | null;
  // The commands of the page for the simulator. It outlives the panel, as the socket does.
  commands: Promise<unknown>;
  // The number of the socket of the page. Each close of the socket gives the page a new one.
  socket: number;
  // The step of the event that caused the last thing that this tab sent on its socket.
  lastOrigin: number;
  failedMessage: string | null;
  listeners: Set<FailureListener>;
  opens: Open[];
  actions: Action[];
  fetches: Fetch[];
  uploads: Upload[];
  timers: (() => void)[];
  captures: Capture[];
  // What the checks of the invariants need.
  sends: number;
  credits: { commands: number; captures: number };
  lastStatus: { snapshot: Status; sendsAtFetch: number } | null;
  appliedFiles: Set<string>;
  clear: { legit: boolean; why: string } | null;
  outgoing: Outgoing | null;
  // The step of the last hard stop of this tab.
  hardStep: number;
  // The last command whose reply this tab took, when that reply accepted a source or a replay.
  lastTaken: Action | null;
  // The user changed something here after that reply.
  changed: boolean;
};
type Helper = {
  alive: boolean;
  source: "silence" | "file" | "stream";
  arg: string;
  loop: boolean;
  playback: "idle" | "armed" | "playing" | "ended";
  // The tab whose socket has the claim of the stream.
  claim: Tab | null;
  // The command that set the source. Null after a change from outside the tabs.
  setBy: Action | null;
  // The `mic.play` that started the file last. Null after each other change.
  playedBy: Action | null;
  // The step of the last change of the helper: a command that it ran, or an event from outside.
  touchedStep: number;
  // The hooks of the helper report a failure in each status.
  hookError: boolean;
};

class Violation extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(`${code}: ${message}`);
  }
}

// Each call into a tab runs in a context that has the tab and the number of the step. The
// context goes with the promises of that call, so a stand-in knows which tab calls it, and which
// step started the work that sends a command.
const als = new AsyncLocalStorage<{ tab: Tab; step: number }>();
let stepNumber = 0;
const enter = <T>(tab: Tab, body: () => T): T => als.run({ tab, step: stepNumber }, body);
const here = (): Tab => {
  const store = als.getStore();
  if (!store) throw new Error("no tab in this call");
  return store.tab;
};

let tabs: Tab[] = [];
let helper: Helper;
let pendingClaimEnds: Capture[] = [];
let violations: Violation[] = [];
let trace: string[] = [];
let counter = 0;
let random: () => number = Math.random;
let refuseNext: boolean | null = null;

function violate(code: string, message: string) {
  if (!SKIP.has(code)) violations.push(new Violation(code, message));
}

const same = (left: readonly unknown[] | undefined, right: readonly unknown[]) =>
  !!left &&
  left.length === right.length &&
  left.every((value, index) => Object.is(value, right[index]));

mock.module("react", () => ({
  ...React,
  useState<T>(initial: T | (() => T)) {
    const tab = here();
    const store = tab.slots;
    const index = tab.slot++;
    if (!(index in store))
      store[index] = typeof initial === "function" ? (initial as () => T)() : initial;
    return [
      store[index],
      (next: T | ((current: T) => T)) => {
        store[index] =
          typeof next === "function" ? (next as (current: T) => T)(store[index] as T) : next;
      },
    ];
  },
  useRef<T>(initial: T) {
    const tab = here();
    const index = tab.slot++;
    if (!(index in tab.slots)) tab.slots[index] = { current: initial };
    return tab.slots[index];
  },
  useCallback<T>(callback: T, deps: readonly unknown[]) {
    const tab = here();
    const index = tab.slot++;
    const previous = tab.slots[index] as { callback: T; deps: readonly unknown[] } | undefined;
    if (!same(previous?.deps, deps)) tab.slots[index] = { callback, deps };
    return (tab.slots[index] as { callback: T }).callback;
  },
  useEffect(effect: () => void | (() => void), deps: readonly unknown[]) {
    const tab = here();
    const store = tab.slots;
    const index = tab.slot++;
    const previous = store[index] as EffectSlot | undefined;
    if (same(previous?.deps, deps)) return;
    tab.effects.push(() => {
      previous?.cleanup?.();
      store[index] = { deps, cleanup: effect() || undefined, effect: true };
    });
  },
}));

// I6: the commands of a tab, and its stop of the audio after a selection of the stream that it
// gave up, go out in the order of the events that caused them. A stop of the audio that goes out
// after a later selection of the stream ends the claim of that selection. And each of them goes
// out only when every earlier command on the same socket has its reply: the server runs a stop of
// the audio at once, so a stop that goes out before the reply to a selection of the stream comes
// before the claim of that selection, and the claim stays with no capture. A close of the socket
// ends the wait: the server gives a closed socket no claim. This check is called before the
// thing that the tab sends is recorded.
function checkOrder(tab: Tab, what: string, origin: number) {
  const open = tab.actions.find((action) => action.socket === tab.socket && !action.replied);
  if (open) {
    violate(
      "I6",
      `${tab.name} sent ${what} before the reply to its ${open.action} of step ${open.origin}, on the same socket`,
    );
  }
  if (origin < tab.lastOrigin) {
    const selection = helper.claim === tab && helper.setBy?.tab === tab ? helper.setBy : null;
    const claim =
      what.startsWith("the stop") && selection && selection.origin > origin
        ? `, and it ended the claim of the later ${selection.action} of step ${selection.origin}`
        : "";
    violate(
      "I6",
      `${tab.name} sent ${what} for step ${origin} after it sent for step ${tab.lastOrigin}${claim}`,
    );
  }
  tab.lastOrigin = Math.max(tab.lastOrigin, origin);
}

// A capture that sent audio tells the server when it stops, at once. The server ends the claim of
// the socket. That claim must be the one of this capture, not of a later selection of the stream.
function captureStop(capture: Capture) {
  const { tab } = capture;
  if (helper.claim !== tab) return;
  const selected = helper.setBy?.tab === tab ? helper.setBy.capture : null;
  if (selected && selected !== capture) {
    violate(
      "I6",
      `the stop of capture ${capture.id} of ${tab.name} ended the claim of capture ${selected.id}`,
    );
  }
  helper.claim = null;
}

function live(capture: Capture) {
  return capture.stops === 0 && capture.failed === null;
}
function endClaim() {
  const tab = helper.claim;
  helper.claim = null;
  if (!tab) return;
  // The server tells the socket at its next audio chunk.
  for (const capture of tab.captures) {
    if (capture.started && live(capture) && !pendingClaimEnds.includes(capture)) {
      pendingClaimEnds.push(capture);
    }
  }
}
function fileKey(arg: string | undefined, loop: boolean | undefined) {
  return `file::${arg ?? ""}::${loop === true ? "loop" : "once"}`;
}
function helperStatus(): Status {
  if (!helper.alive) return { alive: false };
  const hooks = helper.hookError ? { hookHealthError: HOOK_ERROR } : {};
  if (helper.source === "silence") {
    return {
      alive: true,
      source: "silence",
      playbackState: "idle",
      connected: false,
      loop: false,
      ...hooks,
    };
  }
  if (helper.source === "file") {
    return {
      alive: true,
      source: "file",
      arg: helper.arg,
      loop: helper.loop,
      playbackState: helper.playback,
      connected: helper.playback === "playing",
      ...hooks,
    };
  }
  const tab = helper.claim;
  const connected = !!tab && tab.captures.some((capture) => capture.started && live(capture));
  return { alive: true, source: "stream", connected, ...hooks };
}
function statusEnabled(status: Status) {
  if (!status.alive) return false;
  if (status.source === "stream") return true;
  return (
    status.source === "file" &&
    (status.playbackState === "armed" || status.playbackState === "playing")
  );
}

// The helper runs one command. A refused command changes nothing.
function commit(action: Action, refuse: boolean): Result {
  const { tab, params } = action;
  const fail = (stderr: string): Result => ({ exitCode: 1, stdout: "", stderr });
  const ok: Result = { exitCode: 0, stdout: "", stderr: "" };
  helper.touchedStep = refuse ? helper.touchedStep : stepNumber;
  const setSource = () => {
    endClaim();
    helper.setBy = action;
    helper.playedBy = null;
    helper.source = params.source === "stream" ? "stream" : (params.source as Helper["source"]);
    helper.arg = helper.source === "file" ? String(params.target) : "";
    helper.loop = helper.source === "file" && params.loop === true;
    helper.playback = helper.source === "file" ? "armed" : "idle";
    // The server gives the claim to the socket that sent the selection, and only while that
    // socket is open.
    if (helper.source === "stream") helper.claim = action.socket === tab.socket ? tab : null;
  };
  if (action.action === "mic.disable") {
    if (refuse) return fail("could not stop the microphone helper");
    endClaim();
    helper.alive = false;
    helper.source = "silence";
    helper.playback = "idle";
    helper.setBy = action;
    helper.playedBy = null;
    return ok;
  }
  if (action.action === "mic.play") {
    if (!helper.alive || helper.source !== "file") return fail("Select an audio file first.");
    if (refuse) return fail("could not play the audio file");
    helper.playback = "playing";
    helper.playedBy = action;
    action.playedShown = showsHelperSource(action.shown);
    return ok;
  }
  if (action.action === "mic.switch" && !helper.alive) {
    return fail("mic helper not running for this device");
  }
  // The helper can refuse each source: a file that it cannot open, a stream or silence that it
  // cannot select before its deadline.
  if (refuse) {
    return fail(params.source === "file" ? "could not open audio file" : "mic helper timed out");
  }
  helper.alive = true;
  setSource();
  return ok;
}

mock.module("../../socket/client-control", () => ({
  runHostAction: (
    action: string,
    params: Record<string, unknown> = {},
    opts?: { signal?: AbortSignal; beforeSend?: () => void },
  ) => {
    const tab = here();
    // The socket of the model is always open, so the hook runs at once. A throw sends nothing.
    opts?.beforeSend?.();
    return new Promise<Result>((resolve, reject) => {
      checkOrder(tab, action, als.getStore()!.step);
      const signal = opts?.signal;
      const record: Action = {
        tab,
        action,
        params,
        result: null,
        settled: false,
        origin: als.getStore()!.step,
        shown: shownBy(tab),
        playedShown: false,
        replyStep: -1,
        capture: params.source === "stream" ? (tab.captures.filter(live).at(-1) ?? null) : null,
        // A command that waited behind another one can go out after its operation was given up.
        abandoned: als.getStore()!.step < tab.hardStep,
        socket: tab.socket,
        replied: false,
        lost: false,
        late: false,
        limit: (signal && limits.get(signal)) ?? null,
        resolve,
        reject,
      };
      // As the socket does: at the limit, the request ends with the reason of the signal.
      signal?.addEventListener(
        "abort",
        () => {
          if (record.settled) return;
          record.settled = true;
          if (tab.outgoing?.action === record) tab.outgoing = null;
          reject(signal.reason);
        },
        { once: true },
      );
      tab.actions.push(record);
      tab.sends++;
      if (record.abandoned && action !== "mic.disable") {
        violate("I2", `${tab.name} sent ${action} for an operation that it gave up`);
      }
      // A Disable that waited behind another command goes out also after a later hard stop.
      const owedDisable = record.abandoned && action === "mic.disable";
      if (!owedDisable) tab.credits.commands--;
      if (tab.credits.commands < 0) {
        violate("I2", `${tab.name} sent ${action} with no action of the user in this tab`);
      }
      // A file in upload is the last change of the user. The selection is for a change before it:
      // it waited for its turn behind an earlier command when the viewer dropped the file.
      if (params.source === "stream" && tab.uploads.some((upload) => !upload.replaced)) {
        violate(
          "I3",
          `${tab.name} sent ${action} for the stream during the upload of a file that the viewer picked after Browser microphone`,
        );
      }
      const silence = action === "mic.switch" && params.source === "silence";
      if (silence) {
        if (!tab.clear) violate("I1", `${tab.name} sent mic.switch silence with no Clear`);
        else if (!tab.clear.legit) {
          violate("I1", `Clear in ${tab.name} changed the helper (${tab.clear.why})`);
        }
        tab.clear = null;
      }
      const capture = tab.captures.find((candidate) => candidate.started && live(candidate));
      if (action === "mic.switch" && params.source !== "stream" && capture) {
        tab.outgoing = {
          capture,
          action: record,
          hard: false,
          failure: null,
          refused: false,
          settled: false,
          touched: false,
        };
      }
    });
  },
  // The tool's own stop of the audio, after a selection of the stream that it gave up.
  stopMicAudio(_udid: string) {
    const tab = here();
    checkOrder(tab, "the stop of its audio", als.getStore()!.step);
    if (helper.claim === tab) helper.claim = null;
  },
  // The page ends its socket after a command with no reply.
  resetExecSocket() {
    closeSocket(here(), false, false);
  },
}));

mock.module("../../client/utils/browser-mic", () => ({
  BROWSER_MIC_FRAME_BLOCKED: "frame blocked",
  BROWSER_MIC_UNSUPPORTED: "unsupported",
  browserMicSupported: () => true,
  browserMicErrorMessage: (error: unknown) =>
    error instanceof Error ? error.message : String(error),
  takeBrowserMicFailure: (_udid: string) => {
    const tab = here();
    const message = tab.failedMessage;
    tab.failedMessage = null;
    return message;
  },
  startBrowserMic: (options: OpenOptions) => {
    const tab = here();
    tab.sends++;
    tab.credits.captures--;
    if (tab.credits.captures < 0) {
      violate("I2", `${tab.name} asked for the microphone with no action of the user in this tab`);
    }
    // A file in upload is the last change of the user. The request is for a change before it.
    if (tab.uploads.some((upload) => !upload.replaced)) {
      violate(
        "I3",
        `${tab.name} asked for the microphone during the upload of a file that the viewer picked after Browser microphone`,
      );
    }
    return new Promise<TestSession>((resolve, reject) => {
      tab.opens.push({ tab, options, done: false, resolve, reject });
    });
  },
  heldBrowserMic: (_udid: string) => here().held,
  holdBrowserMic: (value: Held) => {
    here().held = value;
  },
  releaseBrowserMic: (_udid: string) => {
    here().held = null;
  },
  stopBrowserMicExcept: (_udid: string) => {},
  queueMicCommand: <T>(_udid: string, send: () => T | Promise<T>) => {
    const tab = here();
    const command = tab.commands.then(send);
    tab.commands = command.then(
      () => {},
      () => {},
    );
    return command;
  },
  reportBrowserMicFailure: (
    udid: string,
    abort: AbortController,
    message: string,
    reason: FailureReason,
  ) => {
    const tab = here();
    if (tab.held && tab.held.abort === abort) {
      tab.held = null;
      if (tab.listeners.size === 0) tab.failedMessage = message;
    }
    for (const listener of Array.from(tab.listeners)) listener(udid, abort, message, reason);
  },
  onBrowserMicFailure: (listener: FailureListener) => {
    const tab = here();
    tab.listeners.add(listener);
    return () => {
      tab.listeners.delete(listener);
    };
  },
}));
mock.module("../../client/utils/drop", () => ({
  uploadFileToTmp: (file: File) => {
    const tab = here();
    replaceUploads(tab);
    return new Promise<string>((resolve, reject) => {
      tab.uploads.push({ tab, name: file.name, replaced: false, resolve, reject });
    });
  },
}));
mock.module("../../client/utils/frame-permission", () => ({
  framePolicyBlocks: () => false,
  requestFramePermission: () => {},
}));

// The time limit of a command of the tool. It ends only at the event "replyLost".
const limits = new WeakMap<AbortSignal, AbortController>();
AbortSignal.timeout = () => {
  const controller = new AbortController();
  limits.set(controller.signal, controller);
  return controller.signal;
};

const globals = globalThis as Record<string, unknown>;
const realSetTimeout = globalThis.setTimeout;
// A press outside the source menu has a target that is no element of the menu.
globals.Element = class {};
globals.window = {
  __SIM_PREVIEW__: { micStatusEndpoint: "/mic-status" },
  addEventListener(name: string, callback: (event?: unknown) => void) {
    if (name === "pagehide") here().pagehide = callback;
    if (name === "mousedown") here().mousedown = callback;
  },
  removeEventListener(name: string, callback: unknown) {
    const tab = als.getStore()?.tab;
    if (tab && name === "mousedown" && tab.mousedown === callback) tab.mousedown = undefined;
  },
};
globals.document = {
  get visibilityState() {
    return als.getStore()?.tab.hidden ? "hidden" : "visible";
  },
  addEventListener(name: string, callback: () => void) {
    if (name === "visibilitychange") here().visibility = callback;
  },
  removeEventListener() {},
};
globals.fetch = () => {
  const tab = here();
  return new Promise<Response>((resolve) => {
    tab.fetches.push({ tab, snapshot: helperStatus(), sendsAtFetch: tab.sends, resolve });
  });
};
globals.setInterval = (callback: () => void) => {
  here().poll = callback;
  return 1;
};
globals.clearInterval = () => {
  const tab = als.getStore()?.tab;
  if (tab) tab.poll = undefined;
};
globals.setTimeout = (callback: () => void, ms?: number) => {
  const tab = als.getStore()?.tab;
  if (!tab) return realSetTimeout(callback, ms);
  tab.timers.push(callback);
  return 0;
};
const { MicTool } = await import("../../client/components/mic-tool");

// ---- The tab and its tree

type Props = Record<string, unknown>;
function newTab(name: string): Tab {
  return {
    name,
    slots: [],
    slot: 0,
    effects: [],
    tree: null,
    mounted: false,
    poll: undefined,
    pagehide: undefined,
    visibility: undefined,
    mousedown: undefined,
    hidden: false,
    held: null,
    commands: Promise.resolve(),
    socket: 1,
    lastOrigin: -1,
    failedMessage: null,
    listeners: new Set(),
    opens: [],
    actions: [],
    fetches: [],
    uploads: [],
    timers: [],
    captures: [],
    sends: 0,
    credits: { commands: 0, captures: 0 },
    lastStatus: null,
    appliedFiles: new Set(),
    clear: null,
    outgoing: null,
    hardStep: -1,
    lastTaken: null,
    changed: false,
  };
}
function render(tab: Tab) {
  enter(tab, () => {
    tab.slot = 0;
    tab.effects = [];
    tab.tree = MicTool({ udid: UDID });
    for (const effect of tab.effects) effect();
  });
}
function unmount(tab: Tab) {
  enter(tab, () => {
    for (const value of tab.slots) {
      if (value && typeof value === "object" && "effect" in value) {
        (value as unknown as EffectSlot).cleanup?.();
      }
    }
  });
  tab.slots = [];
  tab.tree = null;
  tab.mounted = false;
  tab.pagehide = undefined;
  tab.visibility = undefined;
  tab.mousedown = undefined;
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
const find = (tab: Tab, key: string, value: unknown) =>
  findAll(tab.tree, (props) => props[key] === value)[0];
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
async function settle() {
  for (let i = 0; i < 4; i++) {
    for (const tab of tabs) if (tab.mounted) render(tab);
    await flush();
  }
  for (const tab of tabs) if (tab.mounted) render(tab);
}
const primaryButton = (tab: Tab) =>
  findAll(tab.tree, (props) =>
    ["Enable", "Disable", "Cancel"].includes(props["aria-label"] as string),
  )[0];
const primaryLabel = (tab: Tab) => primaryButton(tab)?.["aria-label"] as string | undefined;
const clearButton = (tab: Tab) => find(tab, "aria-label", "Clear source");
const sourceButton = (tab: Tab) => find(tab, "aria-label", "Choose microphone source");
const browserItem = (tab: Tab) => find(tab, "children", "Browser microphone");
const loopButton = (tab: Tab) =>
  findAll(
    tab.tree,
    (props) => typeof props["aria-label"] === "string" && props["aria-label"].startsWith("Loop:"),
  )[0];
const playButton = (tab: Tab) => findAll(tab.tree, (props) => "data-mic-play-button" in props)[0];
const preview = (tab: Tab) => findAll(tab.tree, (props) => "micName" in props)[0];
const errors = (tab: Tab) =>
  findAll(tab.tree, (props) => props.kind === "error" && typeof props.message === "string").map(
    (props) => props.message as string,
  );
const enabled = (props: Props | undefined) => !!props && props.disabled !== true;
function shownBy(tab: Tab): Shown | null {
  const tile = tab.mounted ? preview(tab) : undefined;
  if (!tile) return null;
  return { mode: tile.mode, fileName: tile.fileName, loop: loopButton(tab)?.["aria-pressed"] };
}
// The helper knows a file by its path. The panel shows the name that the viewer dropped, or the
// last part of the path.
function showsHelperSource(shown: Shown | null) {
  if (!shown) return false;
  if (helper.source === "stream") return shown.mode === "browser";
  if (helper.source !== "file") return shown.mode === "silence";
  const name = helper.arg.split("/").pop()!;
  const names = [name, name.replace(/^serve-sim-micsrc-/, "")];
  return (
    shown.mode === "file" && names.includes(String(shown.fileName)) && shown.loop === helper.loop
  );
}
function press(tab: Tab, props: Props) {
  enter(tab, () =>
    (props.onClick as (event: unknown) => void)({ stopPropagation() {}, target: {} }),
  );
}

const unsettled = (tab: Tab) => tab.actions.filter((action) => !action.settled);
const inFlight = (tab: Tab) => unsettled(tab).filter((action) => !action.abandoned);
const liveOpens = (tab: Tab) =>
  tab.opens.filter((open) => !open.done && !open.options.signal.aborted);
const quiet = (tab: Tab) =>
  unsettled(tab).length === 0 &&
  liveOpens(tab).length === 0 &&
  tab.uploads.length === 0 &&
  tab.timers.length === 0 &&
  tab.fetches.length === 0;

// ---- Events

function userAction(tab: Tab) {
  tab.credits.commands++;
  tab.credits.captures++;
  tab.changed = true;
  if (tab.outgoing) tab.outgoing.touched = true;
}
// The feed of the tab ends at once, and the tab gives up its operation in flight.
function hardStop(tab: Tab) {
  // A hard stop takes back each change that the tab has not sent.
  tab.credits.commands = 0;
  tab.credits.captures = 0;
  if (tab.outgoing) tab.outgoing.hard = true;
  tab.hardStep = stepNumber;
  for (const action of unsettled(tab)) action.abandoned = true;
}
function failCapture(capture: Capture, reason: FailureReason, message: string) {
  if (!live(capture)) return;
  capture.failed = reason;
  // A capture that sent audio stops itself and tells the server, when its socket is open.
  if (capture.started && reason !== "disconnected") captureStop(capture);
  const outgoing = capture.tab.outgoing;
  if (outgoing?.capture === capture && !outgoing.settled && reason !== "disconnected") {
    outgoing.failure = message;
  } else if (outgoing?.capture !== capture || reason === "disconnected") {
    hardStop(capture.tab);
  }
  enter(capture.tab, () => capture.options.onError(message, reason));
}
function grant(tab: Tab, open: Open): Capture {
  const capture: Capture = {
    tab,
    id: ++counter,
    options: open.options,
    started: false,
    stops: 0,
    failed: null,
    api: {
      label: `Microphone ${counter}`,
      start() {
        capture.started = true;
        // The claim went to another socket before this tab sent its first chunk.
        if (helper.claim !== tab && !pendingClaimEnds.includes(capture)) {
          pendingClaimEnds.push(capture);
        }
      },
      stop() {
        capture.stops++;
        if (capture.stops > 1) violate("I4", `${tab.name} stopped capture ${capture.id} twice`);
        // A capture that sent audio tells the server that it stopped. One that failed did so
        // at its failure, and one that never started has no claim to end.
        else if (capture.started && capture.failed === null) captureStop(capture);
      },
    },
  };
  tab.captures.push(capture);
  return capture;
}

// The viewer left each file that is in upload: a pick of another source, or a closed panel.
function replaceUploads(tab: Tab) {
  for (const upload of tab.uploads) upload.replaced = true;
}

// The socket of the tab closes: the connection ended, or the page ended it after a command with no
// reply. The server ends each claim of the socket, and a command of the socket that lands later
// gives it none. Each request in flight ends with an error, and a capture that sends audio stops.
function closeSocket(tab: Tab, serverCanHaveCommands: boolean, feedFirst: boolean) {
  const sending = tab.captures.find((capture) => capture.started && live(capture));
  tab.socket++;
  if (helper.claim === tab) helper.claim = null;
  const rejectAll = () => {
    for (const action of unsettled(tab)) {
      // The server can have the command or not.
      if (serverCanHaveCommands && action.result === null && !action.lost && random() < 0.5) {
        action.result = commit(action, false);
      }
      action.settled = true;
      if (tab.outgoing?.action === action) tab.outgoing = null;
      action.reject(new Error("WebSocket closed"));
    }
  };
  const failFeed = () => {
    if (sending) failCapture(sending, "disconnected", DISCONNECTED);
  };
  if (feedFirst) {
    failFeed();
    rejectAll();
  } else {
    rejectAll();
    failFeed();
  }
}

type Event = { tab?: Tab; name: string; weight: number; run(): void };

// Every event that can happen now. `name` is also the word of a fixed sequence.
function possibleEvents(): Event[] {
  const events: Event[] = [];
  for (const tab of tabs) {
    const add = (name: string, weight: number, run: () => void) =>
      events.push({ tab, name, weight, run });
    if (tab.hidden) {
      // The viewer comes back to the page. The tool reads the status at once.
      add("show", 3, () => {
        tab.hidden = false;
        if (tab.visibility) enter(tab, () => tab.visibility!());
      });
    } else if (!tab.mounted) {
      add("reopen", 3, () => {
        tab.mounted = true;
        render(tab);
      });
    } else {
      const primary = primaryButton(tab);
      if (enabled(primary)) {
        add("primary", 4, () => {
          userAction(tab);
          if (primaryLabel(tab) === "Disable") {
            hardStop(tab);
            // Disable takes back every earlier change: only `mic.disable` goes out for it.
            tab.credits.commands = 1;
            tab.credits.captures = 0;
          }
          press(tab, primary!);
        });
      }
      const clear = clearButton(tab);
      if (enabled(clear)) {
        add("clear", 4, () => {
          userAction(tab);
          const last = tab.lastStatus;
          const feed = primaryLabel(tab) === "Disable";
          // A command of a given-up operation can still change the helper, so it counts too.
          const idle = unsettled(tab).length === 0 && liveOpens(tab).length === 0;
          const fresh = !!last && last.sendsAtFetch === tab.sends;
          const ended =
            fresh &&
            last!.snapshot.alive &&
            last!.snapshot.source === "file" &&
            last!.snapshot.playbackState === "ended";
          const own =
            ended && tab.appliedFiles.has(fileKey(last!.snapshot.arg, last!.snapshot.loop));
          tab.clear = {
            legit: feed || (idle && own),
            why: `no feed is enabled here, operation in flight: ${!idle}, latest status read is current: ${fresh}, it shows an ended file: ${ended}, this tab applied that file: ${own}`,
          };
          press(tab, clear!);
        });
      }
      if (enabled(loopButton(tab))) {
        add("loop", 1, () => {
          userAction(tab);
          press(tab, loopButton(tab)!);
        });
      }
      if (enabled(playButton(tab))) {
        add("play", 1, () => {
          userAction(tab);
          press(tab, playButton(tab)!);
        });
      }
      const item = browserItem(tab);
      if (item) {
        add("browser", 4, () => {
          userAction(tab);
          replaceUploads(tab);
          press(tab, item);
        });
        // A press outside the menu closes it. It is no change of the source.
        if (tab.mousedown) add("away", 0.5, () => enter(tab, () => tab.mousedown!({ target: {} })));
      } else if (enabled(sourceButton(tab))) {
        add("menu", 2, () => press(tab, sourceButton(tab)!));
        add("browser", 4, () => {
          userAction(tab);
          replaceUploads(tab);
          press(tab, sourceButton(tab)!);
          render(tab);
          press(tab, browserItem(tab)!);
        });
      }
      // A drop needs no control, so it can come at any time.
      add("file", 4, () => {
        userAction(tab);
        const input = find(tab, "type", "file")!;
        const name = `clip-${++counter}.wav`;
        const file = new File([new Uint8Array([1, 2, 3])], name, { type: "audio/wav" });
        enter(tab, () => {
          void (input.onChange as (event: unknown) => Promise<void>)({
            currentTarget: { files: [file], value: name },
          });
        });
      });
      // The viewer closes the Tools panel. The page and its socket stay.
      const busy = unsettled(tab).length > 0 || liveOpens(tab).length > 0;
      add("close", busy ? 1 : 0.4, () => {
        hardStop(tab);
        replaceUploads(tab);
        unmount(tab);
      });
      if (tab.pagehide) {
        add("pagehide", 0.3, () => {
          hardStop(tab);
          enter(tab, () => tab.pagehide!());
        });
      }
      // The viewer goes to another browser tab. Nothing stops, and the polls wait.
      add("hide", 0.4, () => {
        tab.hidden = true;
        if (tab.visibility) enter(tab, () => tab.visibility!());
      });
    }
    if (tab.mounted && tab.poll) add("poll", 3, () => enter(tab, () => tab.poll!()));
    if (tab.fetches.length > 0) {
      const deliver = (mode: "ok" | "503" | "timeout") => {
        const fetch = tab.fetches.shift()!;
        if (mode === "503") return fetch.resolve(new Response("unavailable", { status: 503 }));
        if (mode === "timeout" && fetch.snapshot.alive) {
          return fetch.resolve(Response.json({ alive: true, error: "helper timeout" }));
        }
        tab.lastStatus = { snapshot: fetch.snapshot, sendsAtFetch: fetch.sendsAtFetch };
        fetch.resolve(Response.json(fetch.snapshot));
      };
      add("status", 6, () => deliver("ok"));
      add("status:503", 0.5, () => deliver("503"));
      add("status:timeout", 0.5, () => deliver("timeout"));
    }
    // The server runs the commands of a device one at a time in the order of their arrival. So a
    // command that the server still has, from before the tab gave it up, runs before each later
    // command of the tab.
    const late = tab.actions.find((action) => action.late && action.result === null);
    if (late) {
      add("commit:late", 4, () => {
        late.result = commit(late, refuseNext ?? random() < 0.2);
      });
    }
    const sent = late
      ? undefined
      : tab.actions.find((action) => action.result === null && !action.settled && !action.lost);
    if (sent) {
      add("commit", 6, () => {
        sent.result = commit(sent, refuseNext ?? random() < 0.2);
      });
      add("commit:refuse", 0, () => {
        sent.result = commit(sent, true);
      });
    }
    // The reply to the command in flight never comes: the connection is open on the side of the
    // page only, or the server does not end the command. The time limit of the command passes. A
    // tool that gave the command no limit waits with no end.
    const waiting = unsettled(tab).find((action) => !action.lost);
    if (waiting) {
      add("replyLost", 0.5, () => {
        waiting.lost = true;
        // The server still has the command to run, or the command never came to it.
        waiting.late = waiting.result === null && random() >= 0.3;
        const reason = new DOMException("The command had no reply in time.", "TimeoutError");
        enter(tab, () => waiting.limit?.abort(reason));
      });
    }
    const committed = tab.actions.find(
      (action) => action.result !== null && !action.settled && !action.lost,
    );
    if (committed) {
      add("reply", 6, () => {
        const result = committed.result!;
        committed.settled = true;
        committed.replied = true;
        const apply = committed.action === "mic.enable" || committed.action === "mic.switch";
        if (!committed.abandoned) {
          const feeds = apply || committed.action === "mic.play";
          tab.lastTaken = feeds && result.exitCode === 0 ? committed : null;
          committed.replyStep = stepNumber;
          if (tab.lastTaken) tab.changed = false;
        }
        if (apply && result.exitCode === 0 && committed.params.source === "file") {
          tab.appliedFiles.add(
            fileKey(String(committed.params.target), committed.params.loop === true),
          );
        }
        if (tab.outgoing?.action === committed) {
          tab.outgoing.settled = true;
          tab.outgoing.refused = result.exitCode !== 0;
          tab.outgoing.touched = false;
        }
        committed.resolve(result);
      });
    }
    const open = tab.opens.find((candidate) => !candidate.done);
    if (open) {
      const aborted = open.options.signal.aborted;
      add("grant", 5, () => {
        open.done = true;
        // The capture checks the signal after the browser's prompt, and stops what it opened.
        if (aborted) return open.reject(new DOMException("Aborted", "AbortError"));
        open.resolve(grant(tab, open).api);
      });
      if (aborted) {
        // A session that was ready before the request ended: the tool must stop it.
        add("grant:late", 1, () => {
          open.done = true;
          open.resolve(grant(tab, open).api);
        });
      }
      add("deny", 1, () => {
        open.done = true;
        // The operation of this request has no source to show for it.
        if (!aborted) tab.lastTaken = null;
        open.reject(
          aborted
            ? new DOMException("Aborted", "AbortError")
            : Object.assign(new Error("Microphone access was refused."), {
                name: "NotAllowedError",
              }),
        );
      });
    }
    if (tab.uploads.length > 0) {
      add("upload", 6, () => {
        const upload = tab.uploads.shift()!;
        upload.resolve(`/tmp/serve-sim-micsrc-${upload.name}`);
      });
      add("upload:fail", 0.4, () => tab.uploads.shift()!.reject(new Error("Upload failed")));
    }
    if (tab.timers.length > 0) add("timer", 4, () => enter(tab, tab.timers.shift()!));
    const ready = tab.captures.find((capture) => live(capture));
    if (ready) add("trackEnded", 2, () => failCapture(ready, "track-ended", TRACK_ENDED));
    const claimEnd = pendingClaimEnds.find((capture) => capture.tab === tab);
    if (claimEnd) {
      add("claimEnded", 3, () => {
        pendingClaimEnds = pendingClaimEnds.filter((capture) => capture !== claimEnd);
        // A new claim of the same socket makes the notice of the old one void.
        if (helper.claim !== tab) failCapture(claimEnd, "claim-ended", CLAIM_ENDED);
      });
    }
    const sending = tab.captures.find((capture) => capture.started && live(capture));
    if (unsettled(tab).length > 0 || sending) {
      add("disconnect", 0.7, () => closeSocket(tab, true, random() >= 0.5));
    }
  }
  const world = (name: string, weight: number, run: () => void) =>
    events.push({
      name,
      weight,
      run() {
        helper.touchedStep = stepNumber;
        run();
      },
    });
  if (helper.alive && helper.source === "file") {
    if (helper.playback === "armed") world("fileStarts", 1.5, () => (helper.playback = "playing"));
    if (helper.playback === "playing" && !helper.loop) {
      world("fileEnds", 2, () => (helper.playback = "ended"));
    }
    // `serve-sim mic play` in a terminal.
    if (helper.playback === "ended") {
      world("externalPlay", 1, () => {
        helper.playback = "playing";
        helper.playedBy = null;
      });
    }
  }
  // `serve-sim mic enable --file` in a terminal. The status gives only the name of such a file,
  // so the panel cannot apply it: its primary button sends `mic.play` for it.
  world("externalFile", 0.5, () => {
    endClaim();
    helper.alive = true;
    helper.source = "file";
    helper.arg = `cli-${++counter}.wav`;
    helper.loop = false;
    helper.playback = "armed";
    helper.setBy = null;
    helper.playedBy = null;
  });
  // The hooks of the helper fail, or work again. The status says so, and nothing else changes.
  events.push({
    name: "hooks",
    weight: 0.2,
    run() {
      helper.hookError = !helper.hookError;
    },
  });
  if (helper.alive) {
    world("helperDies", 0.3, () => {
      endClaim();
      helper.alive = false;
      helper.source = "silence";
      helper.playback = "idle";
      helper.setBy = null;
      helper.playedBy = null;
    });
  }
  return events;
}

function checkStep() {
  for (const tab of tabs) {
    if (inFlight(tab).length + liveOpens(tab).length > 1) {
      violate(
        "I3",
        `${tab.name} has ${inFlight(tab).length} commands and ${liveOpens(tab).length} microphone requests in flight`,
      );
    }
    const outgoing = tab.outgoing;
    if (outgoing && !outgoing.settled && !outgoing.hard && outgoing.capture.stops > 0) {
      violate(
        "I4",
        `${tab.name} stopped the outgoing capture ${outgoing.capture.id} before the reply to its switch`,
      );
    }
    if (outgoing && outgoing.settled && quiet(tab)) {
      const capture = outgoing.capture;
      const superseded = outgoing.hard || outgoing.touched;
      const streamKept =
        helper.alive &&
        helper.source === "stream" &&
        helper.claim === tab &&
        helper.setBy?.tab === tab;
      if (!outgoing.refused && !outgoing.hard && capture.stops !== 1) {
        violate("I4", `${tab.name} did not stop the outgoing capture after the switch landed`);
      }
      if (outgoing.refused && outgoing.failure && !superseded && streamKept && tab.mounted) {
        if (primaryLabel(tab) !== "Enable" || !errors(tab).includes(outgoing.failure)) {
          violate(
            "I4",
            `${tab.name} lost the failure of the outgoing capture after a refused switch (${primaryLabel(tab)}, errors: ${JSON.stringify(errors(tab))})`,
          );
        }
      }
      tab.outgoing = null;
    }
    if (quiet(tab)) {
      tab.credits.commands = 0;
      tab.credits.captures = 0;
      tab.clear = null;
    }
  }
  const first = violations[0];
  if (first) throw first;
}

async function step(tab: Tab | undefined, name: string) {
  const event = possibleEvents().find(
    (candidate) => candidate.name === name && candidate.tab === tab,
  );
  if (!event) throw new Error(`"${name}" cannot happen now in ${tab?.name ?? "the helper"}`);
  trace.push(`${tab?.name ?? "helper"} ${name}`);
  stepNumber++;
  event.run();
  await settle();
  checkStep();
}
const can = (tab: Tab | undefined, name: string) =>
  possibleEvents().some((candidate) => candidate.name === name && candidate.tab === tab);

// Every reply comes, every prompt is answered, every upload ends.
async function drain(refuse: boolean | null) {
  refuseNext = refuse;
  try {
    for (let round = 0; round < 200; round++) {
      const next = possibleEvents().find((event) =>
        [
          "status",
          "commit",
          "commit:late",
          "reply",
          "grant",
          "upload",
          "timer",
          "claimEnded",
        ].includes(event.name),
      );
      if (!next) return;
      await step(next.tab, next.name);
    }
    throw new Violation("I5", "the panel still has work in flight after 200 replies");
  } finally {
    refuseNext = null;
  }
}

// I5: with nothing in flight, one healthy status read gives a consistent panel.
async function checkConvergence() {
  await drain(null);
  for (const tab of tabs) {
    if (tab.hidden) await step(tab, "show");
    if (!tab.mounted || !tab.poll) continue;
    for (let read = 0; read < 2; read++) {
      const sendsBefore = tab.sends;
      await step(tab, "poll");
      await drain(null);
      const status = helperStatus();
      const where = `${tab.name} after healthy poll ${read + 1} (${JSON.stringify(status)})`;
      if (tab.sends !== sendsBefore) violate("I2", `${where}: the poll sent an action`);
      if (!enabled(sourceButton(tab))) violate("I5", `${where}: the panel is still busy`);
      const label = primaryLabel(tab);
      const wanted = statusEnabled(status) ? "Disable" : "Enable";
      if (label !== wanted || !enabled(primaryButton(tab))) {
        violate("I5", `${where}: the primary button is ${label}, expected ${wanted}`);
      }
      const mode = preview(tab)?.mode;
      if (statusEnabled(status) && !showsHelperSource(shownBy(tab))) {
        violate("I5", `${where}: the panel shows ${JSON.stringify(shownBy(tab))}`);
      }
      if (enabled(clearButton(tab)) !== (mode !== "silence")) {
        violate("I5", `${where}: Clear is not available for ${String(mode)}`);
      }
      if (errors(tab).includes(HOOK_ERROR) !== (status.hookHealthError !== undefined)) {
        violate("I5", `${where}: the error of the hooks is ${JSON.stringify(errors(tab))}`);
      }
      for (const capture of tab.captures) {
        if (!live(capture)) continue;
        const feeds =
          capture.started && status.alive && status.source === "stream" && helper.claim === tab;
        if (!feeds) violate("I5", `${where}: capture ${capture.id} is open and feeds nothing`);
      }
      checkStep();
    }
  }
}

// The last change of the user wins. This check runs when every reply came and before the next
// poll, for a tab whose last reply accepted a source or a replay, with no change of the user after
// that reply. When the helper still has what that command gave it, a panel that shows Disable
// shows the helper's source: a change that the user made during the action was applied after it.
// And the panel shows Disable when nothing changed the helper since. A tab with a hard stop after
// that reply is not checked.
function checkLatestWins() {
  for (const tab of tabs) {
    if (!tab.mounted || !quiet(tab) || tab.changed) continue;
    const last = tab.lastTaken;
    if (!last || !statusEnabled(helperStatus())) continue;
    // A replay of a file that the panel did not show says nothing about the shown source.
    const play = last.action === "mic.play";
    if (play ? helper.playedBy !== last || !last.playedShown : helper.setBy !== last) continue;
    // A hard stop after that reply took back each change that the tab had not sent. A file whose
    // upload was in progress stays in the panel, so the panel can show it until the next poll.
    if (tab.hardStep > last.replyStep) continue;
    const label = primaryLabel(tab);
    const shown = shownBy(tab);
    if (label === "Disable" && !showsHelperSource(shown)) {
      violate(
        "I3",
        `${tab.name} shows ${JSON.stringify(shown)} and the helper has ${helper.source} ${helper.arg} loop ${helper.loop}: the last change of the user did not win`,
      );
    }
    if (label !== "Disable" && helper.touchedStep <= last.replyStep) {
      violate(
        "I3",
        `${tab.name} shows ${String(label)} after the helper accepted ${last.action} of this tab, and nothing changed since`,
      );
    }
  }
  checkStep();
}

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function start(twoTabs: boolean, alive = true) {
  for (const tab of tabs) if (tab.mounted) unmount(tab);
  await flush();
  tabs = twoTabs ? [newTab("A"), newTab("B")] : [newTab("A")];
  helper = {
    alive,
    source: "silence",
    arg: "",
    loop: false,
    playback: "idle",
    claim: null,
    setBy: null,
    playedBy: null,
    touchedStep: 0,
    hookError: false,
  };
  pendingClaimEnds = [];
  violations = [];
  trace = [];
  counter = 0;
  stepNumber = 0;
  refuseNext = null;
  for (const tab of tabs) {
    tab.mounted = true;
    render(tab);
  }
  await settle();
  await drain(false);
}

// The words of a script: "A file", "B primary", "fileEnds". "A ok" is a commit and its reply.
// A word that ends with "?" is skipped when it cannot happen.
async function play(script: string[]) {
  for (const word of script) {
    const optional = word.endsWith("?");
    const parts = (optional ? word.slice(0, -1) : word).split(" ");
    const tab =
      parts.length === 2 ? tabs.find((candidate) => candidate.name === parts[0]) : undefined;
    const name = parts.at(-1)!;
    if ((name === "ok" || name === "refused") && optional && !can(tab, "commit")) continue;
    if (name === "ok") {
      refuseNext = false;
      await step(tab, "commit");
      refuseNext = null;
      await step(tab, "reply");
    } else if (name === "refused") {
      await step(tab, "commit:refuse");
      await step(tab, "reply");
    } else if (name === "drain") {
      await drain(false);
    } else if (!optional || can(tab, name)) {
      await step(tab, name);
    }
  }
}

const FILE_ARMED = ["A file", "A upload", "A primary", "A ok"];
const FILE_PLAYING = [...FILE_ARMED, "fileStarts", "A poll", "A status"];
const FILE_ENDED = [...FILE_PLAYING, "fileEnds", "A poll", "A status"];
const BROWSER = ["A browser", "A primary", "A grant", "A ok"];
// `mic.enable` for the stream is in flight.
const BROWSER_ENABLING = ["A browser", "A primary", "A grant"];
// A file that the CLI enabled played to its end. Its primary button sends `mic.play`.
const CLI_FILE_ENDED = ["externalFile", "fileStarts", "fileEnds", "A poll", "A status"];
// The states that a random sequence starts from. The source menu is open in some of them, so a
// pick of Browser microphone can come while an action is in flight. In the last six, an action
// is in flight at the start.
const STARTS: string[][] = [
  [],
  FILE_ARMED,
  FILE_PLAYING,
  FILE_ENDED,
  BROWSER,
  [...BROWSER, "A menu"],
  [...FILE_PLAYING, "A menu"],
  [...FILE_ENDED, "A browser"],
  CLI_FILE_ENDED,
  [...FILE_ENDED, "A menu", "A play"],
  [...CLI_FILE_ENDED, "A menu", "A primary"],
  BROWSER_ENABLING,
  [...BROWSER_ENABLING, "A close", "A reopen"],
  [...FILE_PLAYING, "A file", "A upload"],
  [...FILE_PLAYING, "A file", "A upload", "A primary", "A close", "A reopen"],
];

async function randomSequence(seed: number) {
  random = mulberry32(seed);
  const twoTabs = random() < 0.5;
  await start(twoTabs, random() < 0.9);
  await play(STARTS[Math.floor(random() * STARTS.length)]!);
  trace.push("--- random events");
  const length = 1 + Math.floor(random() * MAX_EVENTS);
  for (let i = 0; i < length; i++) {
    const events = possibleEvents().filter((event) => event.weight > 0);
    let pick = random() * events.reduce((sum, event) => sum + event.weight, 0);
    const event = events.find((candidate) => (pick -= candidate.weight) < 0) ?? events.at(-1)!;
    await step(event.tab, event.name);
  }
  trace.push("--- every reply comes, then a healthy poll");
  await drain(null);
  checkLatestWins();
  await checkConvergence();
}

// The sequences of the reviews of this panel. Each one ends with every reply, the check of the
// last change, and the convergence check.
const FIXED: Record<string, { tabs?: 2; script: string[] }> = {
  // PR #697, sixth review.
  "a file dropped while a granted Enable of the browser microphone waits behind a command of an earlier tool":
    {
      script: [
        ...BROWSER_ENABLING,
        "A close",
        "A reopen",
        "A browser",
        "A primary",
        "A grant",
        "A file",
        "A ok",
        "A upload",
      ],
    },
  "a file dropped while a granted switch to the browser microphone waits behind a command of an earlier tool":
    {
      script: [
        ...FILE_PLAYING,
        "A loop",
        "A close",
        "A reopen",
        "A status",
        "A browser",
        "A grant",
        "A file",
        "A ok",
        "A upload",
      ],
    },
  // PR #697, fifth review.
  "a command with no reply, after the Tools panel closed: its stop of the audio does not go out on the same socket":
    {
      script: [...BROWSER_ENABLING, "A close", "A replyLost", "A commit:late", "A reopen"],
    },
  "a tool that starts after a command with no reply is not held with no end": {
    script: [
      ...BROWSER_ENABLING,
      "A close",
      "A reopen",
      "A file",
      "A upload",
      "A primary",
      "A replyLost",
      "A commit:late",
      "A drain",
    ],
  },
  "no reply to a switch from the browser microphone to a file, and the file plays": {
    script: [...BROWSER, "A file", "A upload", "A replyLost", "A commit:late", "A status"],
  },
  "no reply to Enable of a file, then the file plays": {
    script: ["A file", "A upload", "A primary", "A replyLost", "A status", "A commit:late"],
  },
  "no reply to Disable, and a second Enable after it": {
    script: [...FILE_PLAYING, "A primary", "A replyLost", "A status", "A primary", "A drain"],
  },
  "a failed upload of a file that took the place of a waiting pick of Browser microphone": {
    script: [...FILE_ENDED, "A menu", "A play", "A browser", "A file", "A upload:fail", "A ok"],
  },
  "a file dropped while a pick of Browser microphone waits takes its place": {
    script: [
      ...FILE_ENDED,
      "A menu",
      "A play",
      "A browser",
      "A file",
      "A ok",
      "A poll",
      "A status",
      "A upload",
    ],
  },
  // PR #697, fourth review.
  "a file dropped during Replay of an ended file becomes the feed": {
    script: [...FILE_ENDED, "A play", "A file", "A upload", "A ok"],
  },
  "a file whose upload ends after the reply to Replay becomes the feed": {
    script: [...FILE_ENDED, "A play", "A file", "A ok", "A upload"],
  },
  "a pick of Browser microphone during Enable of an ended file of the CLI": {
    script: [...CLI_FILE_ENDED, "A menu", "A primary", "A browser", "A ok"],
  },
  "a file dropped during a refused Replay waits for Enable": {
    script: [...FILE_ENDED, "A play", "A file", "A upload", "A refused"],
  },
  "the Tools panel closes and opens during Enable of the browser microphone": {
    script: [
      ...BROWSER_ENABLING,
      "A close",
      "A reopen",
      "A browser",
      "A primary",
      "A grant",
      "A commit",
      "A commit?",
      "A reply",
    ],
  },
  "a Disable from before the Tools panel closed goes to the helper before the next change": {
    script: [
      ...FILE_PLAYING,
      "A file",
      "A upload",
      "A primary",
      "A close",
      "A reopen",
      "A status",
      "A browser",
      "A grant",
      "A commit",
      "A commit?",
      "A reply",
    ],
  },
  "a hidden page reads no status, and reads it at once when the viewer comes back": {
    script: [...FILE_PLAYING, "A hide", "fileEnds", "A poll", "A show", "A status"],
  },
  "a press outside the source menu closes it and changes no source": {
    script: [...FILE_PLAYING, "A menu", "A away", "A poll", "A status"],
  },
  "the error of the hooks shows beside each source, and goes when the hooks work again": {
    script: ["hooks", "A poll", "A status", ...FILE_ARMED, "A poll", "A status", "hooks"],
  },
  "Enable with no source during a refused Clear, after another session enabled a file": {
    script: [...FILE_ENDED, "A clear", "A primary", "externalFile", "A refused", "A status"],
  },
  // PR #697, third review: the two defects that this machine removes.
  "a track that ends during a switch from a file to the browser microphone, then Clear": {
    script: [
      ...FILE_PLAYING,
      "A browser",
      "A grant",
      "A commit",
      "A trackEnded",
      "A reply",
      "A clear",
    ],
  },
  "a track that ends during Enable of the browser microphone on an ended file, then Clear": {
    script: [...FILE_ENDED, "A browser", "A primary", "A grant", "A trackEnded", "A ok", "A clear"],
  },
  "a track that ends during that Enable, then a poll and Clear before the reply": {
    script: [
      ...FILE_ENDED,
      "A browser",
      "A primary",
      "A grant",
      "A trackEnded",
      "A poll",
      "A status",
      "A clear",
      "A drain",
    ],
  },
  "a refused Disable during a switch, with a second file that waits": {
    script: [
      ...FILE_PLAYING,
      "A file",
      "A upload",
      "A file",
      "A upload",
      "A primary",
      "A ok",
      "A refused",
      "A drain",
    ],
  },
  "a command that waits behind another one is not sent after Disable": {
    script: [
      ...FILE_PLAYING,
      "A file",
      "A upload",
      "A pagehide",
      "A file",
      "A upload",
      "A primary",
      "A drain",
    ],
  },
  "a page hide during an upload takes back the change of the feed": {
    script: [...FILE_PLAYING, "A file", "A pagehide", "A upload", "A drain"],
  },
  "a second file dropped during a switch from the browser microphone to a file": {
    script: [...BROWSER, "A file", "A upload", "A file", "A upload", "A refused", "A drain"],
  },
  "a second file dropped during that switch, after the outgoing track ended, both files refused": {
    script: [
      ...BROWSER,
      "A file",
      "A upload",
      "A trackEnded",
      "A file",
      "A upload",
      "A refused",
      "A status",
      "A refused?",
      "A status?",
    ],
  },
  // PR #697, second review.
  "a closed connection during a switch from the browser microphone to a file, then Clear": {
    script: [...BROWSER, "A file", "A upload", "A commit", "A disconnect", "A clear"],
  },
  "Clear within one poll of an ended track": {
    script: [...BROWSER, "A trackEnded", "A clear"],
  },
  "a pick of Browser microphone during a switch from it to a file": {
    script: [...BROWSER, "A menu", "A file", "A upload", "A browser", "A ok", "A grant", "A ok"],
  },
  "a pick of Browser microphone after a refused switch with no status read": {
    script: [
      ...BROWSER,
      "A file",
      "A upload",
      "A refused",
      "A status:503",
      "A timer",
      "A status:503",
      "A timer",
      "A status:503",
      "A browser",
      "A grant",
      "A ok",
    ],
  },
  // PR #697, first review.
  "Clear after another tab took the source (claim ended)": {
    tabs: 2,
    script: [...BROWSER, "B file", "B upload", "B primary", "B ok", "A claimEnded", "A clear"],
  },
  "Clear after another tab took the source (track ended)": {
    tabs: 2,
    script: [...BROWSER, "B file", "B upload", "B primary", "B ok", "A trackEnded", "A clear"],
  },
  "Clear after another tab took the source (connection closed)": {
    tabs: 2,
    script: [...BROWSER, "B file", "B upload", "B primary", "B ok", "A disconnect", "A clear"],
  },
  "Disable during the permission prompt of a hot switch, then Clear": {
    script: [...FILE_PLAYING, "A browser", "A primary", "A clear?", "A ok", "A grant:late?"],
  },
  // PR #697, review by a person.
  "a poll that finds the ended file playing again after a pick of Browser microphone": {
    script: [...FILE_ENDED, "A browser", "externalPlay", "A poll", "A status"],
  },
  "a poll that finds the ended file playing again after a staged file": {
    script: [...FILE_ENDED, "A file", "A upload", "A loop", "externalPlay", "A poll", "A status"],
  },
  "a refused microphone and a failed status read": {
    script: [...FILE_PLAYING, "A browser", "A deny", "A status:timeout"],
  },
  "the outgoing track ends during a switch to a file": {
    script: [...BROWSER, "A file", "A upload", "A trackEnded", "A ok"],
  },
  "the claim of the outgoing capture ends before the reply to the switch": {
    script: [...BROWSER, "A file", "A upload", "A commit", "A claimEnded", "A reply"],
  },
  "a refused file after the outgoing track ended": {
    script: [...BROWSER, "A file", "A upload", "A trackEnded", "A refused", "A status"],
  },
};

type Failure = { name: string; code: string; message: string; trace: string[] };
async function run(name: string, body: () => Promise<void>): Promise<Failure | null> {
  try {
    await body();
    return null;
  } catch (error) {
    const code = error instanceof Violation ? error.code : "error";
    const message = error instanceof Error ? error.message : String(error);
    return { name, code, message, trace: [...trace] };
  }
}
function describeFailure(failure: Failure) {
  return `${failure.name}\n  ${failure.message}\n  ${failure.trace.join("\n  ")}`;
}

if (ONLY_SEED === null) {
  for (const [name, fixed] of Object.entries(FIXED)) {
    test(`fixed sequence: ${name}`, async () => {
      const failure = await run(name, async () => {
        // A fixed sequence has no chance in it: a bare "commit" is never refused.
        random = () => 0.99;
        await start(fixed.tabs === 2);
        await play(fixed.script);
        await drain(false);
        checkLatestWins();
        await checkConvergence();
      });
      if (failure && REPORT) console.log(`FIXED ${describeFailure(failure)}`);
      else if (failure) throw new Error(describeFailure(failure));
    });
  }
}

test(`random sequences keep the invariants of the panel`, async () => {
  const seeds = ONLY_SEED === null ? Array.from({ length: RUNS }, (_, i) => i + 1) : [ONLY_SEED];
  const failures: Failure[] = [];
  for (const seed of seeds) {
    const failure = await run(`seed ${seed}`, () => randomSequence(seed));
    if (failure) failures.push(failure);
    if (ONLY_SEED !== null) console.log([...trace, failure?.message ?? "no violation"].join("\n"));
  }
  if (REPORT) {
    const byCode = new Map<string, Failure[]>();
    for (const failure of failures) {
      byCode.set(failure.code, [...(byCode.get(failure.code) ?? []), failure]);
    }
    console.log(`${seeds.length} sequences, ${failures.length} with a violation`);
    for (const [code, list] of byCode) {
      console.log(`${code}: ${list.length} (${list.map((failure) => failure.name).join(", ")})`);
    }
    for (const failure of failures) {
      console.log(`VIOLATION ${failure.name} ${failure.message}`);
      console.log(`TRACE ${failure.name}: ${failure.trace.join("; ")}`);
    }
    return;
  }
  expect(failures.slice(0, 5).map(describeFailure)).toEqual([]);
}, 120_000);

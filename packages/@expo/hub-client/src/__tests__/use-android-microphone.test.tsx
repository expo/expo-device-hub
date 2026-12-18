import { afterEach, beforeEach, expect, test } from "bun:test";
import { useEffect, useLayoutEffect, useRef } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import {
  type BrowserMicrophoneSession,
  type BrowserMicrophoneSessionOptions,
} from "../browser-microphone";
import { type DeviceMicrophoneSource } from "../types";
import { useAndroidMicrophone } from "../useAndroidMicrophone";
import { deferred } from "./browser-microphone-fakes";
import { createGlobalStubs } from "./test-globals";

const { stubGlobal, restoreGlobals } = createGlobalStubs();
const BASE = "http://localhost:8081/vendor/serve-emu";
const MICROPHONE_POLL_MS = 2500;

type Source = DeviceMicrophoneSource;
const SILENCE: Source = { kind: "silence" };
const CLIP: Source = {
  kind: "audio",
  label: "clip.wav",
  loop: false,
  positionMs: 0,
  durationMs: 2000,
  finished: false,
};
const LIVE: Source = {
  kind: "stream",
  label: "browser",
  sampleRate: 48_000,
  bufferedMs: 0,
  droppedMs: 0,
};

const microphone = (source: Source, supported = true) => ({
  serial: "emulator-5554",
  supported,
  stream: source.kind === "silence" ? "idle" : "streaming",
  source,
  lastError: null,
});
const ok = (source: Source, supported = true) =>
  Response.json({ ok: true, microphone: microphone(source, supported) });

type Call = { method: string; path: string; url: URL; init: RequestInit | undefined };
type FakeSession = BrowserMicrophoneSession & {
  options: BrowserMicrophoneSessionOptions;
  stops: number;
};

let renderer: ReactTestRenderer | undefined;
let client: ReturnType<typeof useAndroidMicrophone>;
/** Requests, session stops, and session starts, in order. */
let log: string[];
let calls: Call[];
let sessions: FakeSession[];
let polls: Array<() => void>;
/** Answers one request. Tests replace it. */
let respond: (call: Call) => Response | Promise<Response>;

const startSession = (options: BrowserMicrophoneSessionOptions): FakeSession => {
  log.push("start");
  const session: FakeSession = {
    options,
    stops: 0,
    stop() {
      log.push("stop");
      // The real session calls back from inside `stop()`.
      if (session.stops++ === 0) {
        options.onEnd?.({ reason: "stopped", error: null });
        options.onClosed?.();
      }
    },
  };
  sessions.push(session);
  return session;
};

beforeEach(() => {
  log = [];
  calls = [];
  sessions = [];
  polls = [];
  respond = () => ok(SILENCE);
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stubGlobal("setInterval", (callback: () => void, ms?: number) => {
    if (ms === MICROPHONE_POLL_MS) polls.push(callback);
    return 0;
  });
  stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const call = {
      method: init?.method ?? "GET",
      path: url.pathname.replace("/vendor/serve-emu", ""),
      url,
      init,
    };
    calls.push(call);
    log.push(`${call.method} ${call.path}`);
    return respond(call);
  });
});

afterEach(async () => {
  if (renderer) await act(async () => renderer?.unmount());
  renderer = undefined;
  restoreGlobals();
});

type Props = {
  device?: string;
  active?: boolean;
  token?: string;
  startSession?: (options: BrowserMicrophoneSessionOptions) => FakeSession;
  onChildMount?: (mic: ReturnType<typeof useAndroidMicrophone>) => void;
  onChildDeviceEffect?: (mic: ReturnType<typeof useAndroidMicrophone>, device: string) => void;
};

function ChildEffectRunner({
  mic,
  device,
  onChildMount,
  onChildDeviceEffect,
}: {
  mic: ReturnType<typeof useAndroidMicrophone>;
  device: string;
  onChildMount?: (mic: ReturnType<typeof useAndroidMicrophone>) => void;
  onChildDeviceEffect?: (mic: ReturnType<typeof useAndroidMicrophone>, device: string) => void;
}) {
  const latest = useRef({ mic, onChildMount, onChildDeviceEffect });
  latest.current = { mic, onChildMount, onChildDeviceEffect };
  useEffect(() => {
    latest.current.onChildMount?.(latest.current.mic);
  }, []);
  useEffect(() => {
    latest.current.onChildDeviceEffect?.(latest.current.mic, device);
  }, [device]);
  return null;
}

function Harness({
  device = "emulator-5554",
  active = true,
  token = "secret",
  startSession: customStartSession = startSession,
  onChildMount,
  onChildDeviceEffect,
}: Props) {
  const scope = `${BASE}|${device}`;
  const scopeRef = useRef(scope);
  useLayoutEffect(() => {
    scopeRef.current = scope;
  }, [scope]);
  client = useAndroidMicrophone({
    active,
    baseUrl: BASE,
    device,
    scope,
    scopeRef,
    token,
    startSession: customStartSession,
  });
  if (onChildMount || onChildDeviceEffect) {
    return (
      <ChildEffectRunner
        mic={client}
        device={device}
        onChildMount={onChildMount}
        onChildDeviceEffect={onChildDeviceEffect}
      />
    );
  }
  return null;
}

async function mount(props: Props = {}) {
  await act(async () => {
    renderer = create(<Harness {...props} />);
  });
}

const update = (props: Props) => act(async () => renderer!.update(<Harness {...props} />));
const writes = () => calls.filter((call) => call.method !== "GET");

test("reads the microphone on mount and on each poll", async () => {
  await mount();
  expect(calls).toHaveLength(1);
  expect(calls[0]!.path).toBe("/api/microphone");
  expect(calls[0]!.url.searchParams.get("device")).toBe("emulator-5554");
  expect(new Headers(calls[0]!.init?.headers).get("Authorization")).toBe("Bearer secret");
  expect(client.microphoneSupported).toBe(true);
  expect(client.microphone).toEqual({
    supported: true,
    stream: "idle",
    source: { kind: "silence" },
    lastError: null,
  });
  expect(client.microphonePending).toBe(false);
  expect(client.microphoneError).toBeNull();
  expect(client.browserMicrophoneState).toBe("idle");

  respond = () => ok(CLIP);
  expect(polls).toHaveLength(1);
  await act(async () => polls[0]!());
  expect(calls).toHaveLength(2);
  expect(client.microphone?.source).toEqual(CLIP);
});

test("reports a physical device as unsupported", async () => {
  respond = () => ok(SILENCE, false);
  await mount();
  expect(client.microphoneSupported).toBe(false);
});

test("an inactive client reads nothing and starts nothing", async () => {
  await mount({ active: false });
  await act(async () => {
    client.startBrowserMicrophone();
    client.setMicrophoneLoop(true);
  });
  expect(calls).toHaveLength(0);
  expect(sessions).toHaveLength(0);
  expect(polls).toHaveLength(0);
  expect(client.microphone).toBeNull();
  expect(client.browserMicrophoneState).toBe("idle");
});

test("a failed read keeps the last status", async () => {
  respond = () => ok(CLIP);
  await mount();
  respond = () => Response.json({ ok: false, error: "adb is gone" }, { status: 500 });
  await act(async () => polls[0]!());
  expect(client.microphone?.source).toEqual(CLIP);
  expect(client.microphoneSupported).toBe(true);
  respond = () => {
    throw new TypeError("network");
  };
  await act(async () => polls[0]!());
  expect(client.microphone?.source).toEqual(CLIP);
});

test("an upload plays once by default and carries the label", async () => {
  await mount();
  const upload = deferred<Response>();
  respond = (call) => (call.method === "POST" ? upload.promise : ok(SILENCE));
  const audio = new Blob(["RIFF"], { type: "audio/wav" });
  await act(async () => client.setMicrophoneAudio(audio, { label: "clip.wav" }));

  const [post] = writes();
  expect(post!.method).toBe("POST");
  expect(post!.path).toBe("/api/microphone/audio");
  expect(Object.fromEntries(post!.url.searchParams)).toEqual({
    loop: "false",
    label: "clip.wav",
    device: "emulator-5554",
  });
  expect(post!.init?.body).toBe(audio);
  const headers = new Headers(post!.init?.headers);
  expect(headers.get("Content-Type")).toBe("audio/wav");
  expect(headers.get("Authorization")).toBe("Bearer secret");
  expect(client.microphonePending).toBe(true);

  await act(async () => upload.resolve(ok(CLIP)));
  expect(client.microphonePending).toBe(false);
  expect(client.microphone?.source).toEqual(CLIP);
  expect(client.microphoneError).toBeNull();
});

test("an upload can ask for a loop", async () => {
  await mount();
  await act(async () => client.setMicrophoneAudio(new Blob(["x"]), { loop: true }));
  const [post] = writes();
  expect(Object.fromEntries(post!.url.searchParams)).toEqual({
    loop: "true",
    device: "emulator-5554",
  });
  expect(new Headers(post!.init?.headers).get("Content-Type")).toBe("application/octet-stream");
});

test("a loop change, a replay, and a clear call their endpoints", async () => {
  await mount();
  await act(async () => client.setMicrophoneLoop(true));
  await act(async () => client.replayMicrophoneAudio());
  await act(async () => client.replayMicrophoneAudio({ loop: false }));
  await act(async () => client.clearMicrophoneAudio());
  expect(writes().map((call) => `${call.method} ${call.path}${call.url.search}`)).toEqual([
    "PATCH /api/microphone/audio?loop=true&device=emulator-5554",
    "POST /api/microphone/replay?device=emulator-5554",
    "POST /api/microphone/replay?loop=false&device=emulator-5554",
    "DELETE /api/microphone/audio?device=emulator-5554",
  ]);
  expect(client.microphonePending).toBe(false);
});

test("a write is ignored while another is in flight", async () => {
  await mount();
  const first = deferred<Response>();
  respond = (call) => (call.method === "GET" ? ok(SILENCE) : first.promise);
  await act(async () => client.setMicrophoneLoop(true));
  await act(async () => client.clearMicrophoneAudio());
  expect(writes()).toHaveLength(1);
  await act(async () => first.resolve(ok(CLIP)));
  await act(async () => client.clearMicrophoneAudio());
  expect(writes()).toHaveLength(2);
});

test("a refused write shows the backend's message and reads the status again", async () => {
  await mount();
  respond = (call) =>
    call.method === "GET"
      ? ok(SILENCE)
      : Response.json({ ok: false, error: "no audio clip loaded" }, { status: 409 });
  await act(async () => client.replayMicrophoneAudio());
  expect(client.microphoneError).toBe("no audio clip loaded");
  expect(client.microphonePending).toBe(false);
  expect(calls.map((call) => call.method)).toEqual(["GET", "POST", "GET"]);

  // The next write clears the message.
  respond = () => ok(SILENCE);
  await act(async () => client.clearMicrophoneAudio());
  expect(client.microphoneError).toBeNull();
});

test("a write that cannot reach the backend reports a failure", async () => {
  await mount();
  respond = (call) => {
    if (call.method === "GET") return ok(SILENCE);
    throw new TypeError("network");
  };
  await act(async () => client.clearMicrophoneAudio());
  expect(client.microphoneError).toBe("Microphone update failed");
  expect(client.microphonePending).toBe(false);
});

test("a read that started before a write never replaces the write's answer", async () => {
  await mount();
  const read = deferred<Response>();
  respond = (call) => (call.method === "GET" ? read.promise : ok(CLIP));
  await act(async () => polls[0]!());
  await act(async () => client.setMicrophoneAudio(new Blob(["x"])));
  expect(client.microphone?.source).toEqual(CLIP);
  await act(async () => read.resolve(ok(SILENCE)));
  expect(client.microphone?.source).toEqual(CLIP);

  // The next read is not stale.
  respond = () => ok(SILENCE);
  await act(async () => polls[0]!());
  expect(client.microphone?.source).toEqual({ kind: "silence" });
});

test("a read that finishes during a write does not replace the status", async () => {
  await mount();
  const write = deferred<Response>();
  respond = (call) => (call.method === "GET" ? ok(SILENCE) : write.promise);
  await act(async () => client.setMicrophoneAudio(new Blob(["x"])));
  respond = (call) => (call.method === "GET" ? ok(LIVE) : write.promise);
  await act(async () => polls[0]!());
  expect(client.microphone?.source).toEqual({ kind: "silence" });
  await act(async () => write.resolve(ok(CLIP)));
  expect(client.microphone?.source).toEqual(CLIP);
});

test("a read that started during a write and lands after it is stale", async () => {
  await mount();
  const write = deferred<Response>();
  const read = deferred<Response>();
  respond = (call) => (call.method === "GET" ? read.promise : write.promise);
  await act(async () => client.setMicrophoneAudio(new Blob(["x"])));
  await act(async () => polls[0]!());
  await act(async () => write.resolve(ok(CLIP)));
  await act(async () => read.resolve(ok(SILENCE)));
  expect(client.microphone?.source).toEqual(CLIP);
});

test("an upload that is ignored during another write keeps browser capture", async () => {
  await mount();
  await act(async () => client.startBrowserMicrophone());
  const first = deferred<Response>();
  respond = (call) => (call.method === "GET" ? ok(SILENCE) : first.promise);
  await act(async () => client.setMicrophoneLoop(true));
  await act(async () => client.setMicrophoneAudio(new Blob(["x"])));
  await act(async () => client.clearMicrophoneAudio());
  expect(writes()).toHaveLength(1);
  expect(sessions[0]!.stops).toBe(0);
  expect(client.browserMicrophoneState).toBe("requesting");
});

test("browser capture goes from requesting to streaming and back", async () => {
  await mount();
  await act(async () => client.startBrowserMicrophone());
  expect(client.browserMicrophoneState).toBe("requesting");
  expect(sessions).toHaveLength(1);
  const { options } = sessions[0]!;
  expect(options.baseUrl).toBe(BASE);
  expect(options.device).toBe("emulator-5554");
  expect(options.token).toBe("secret");

  await act(async () => options.onStreaming?.());
  expect(client.browserMicrophoneState).toBe("streaming");
  await act(async () =>
    options.onStatus?.({
      supported: true,
      status: { supported: true, stream: "waiting", source: LIVE, lastError: null },
    }),
  );
  expect(client.microphone).toEqual({
    supported: true,
    stream: "waiting",
    source: LIVE,
    lastError: null,
  });

  log.length = 0;
  await act(async () => client.stopBrowserMicrophone());
  expect(sessions[0]!.stops).toBe(1);
  expect(client.browserMicrophoneState).toBe("idle");
  expect(client.microphoneError).toBeNull();
  // The stop reads the status again, once.
  expect(log).toEqual(["stop", "GET /api/microphone"]);
  expect(client.microphone?.source).toEqual({ kind: "silence" });
});

test("a second start does not open a second microphone", async () => {
  await mount();
  await act(async () => {
    client.startBrowserMicrophone();
    client.startBrowserMicrophone();
  });
  await act(async () => client.startBrowserMicrophone());
  expect(sessions).toHaveLength(1);
});

test("startBrowserMicrophone is ignored while an HTTP write is in flight", async () => {
  await mount();
  const pendingWrite = deferred<Response>();
  respond = (call) => (call.method === "GET" ? ok(SILENCE) : pendingWrite.promise);
  await act(async () => client.setMicrophoneAudio(new Blob(["x"])));
  expect(client.microphonePending).toBe(true);
  await act(async () => client.startBrowserMicrophone());
  expect(sessions).toHaveLength(0);
  expect(client.browserMicrophoneState).toBe("idle");
  await act(async () => pendingWrite.resolve(ok(CLIP)));
  await act(async () => client.startBrowserMicrophone());
  expect(sessions).toHaveLength(1);
});

test("a stop without a session does nothing", async () => {
  await mount();
  await act(async () => client.stopBrowserMicrophone());
  expect(calls).toHaveLength(1);
});

test("a capture that fails shows its error and goes idle", async () => {
  await mount();
  await act(async () => client.startBrowserMicrophone());
  log.length = 0;
  await act(async () =>
    sessions[0]!.options.onEnd?.({
      reason: "failed",
      error: "Microphone permission was denied.",
    }),
  );
  expect(client.browserMicrophoneState).toBe("idle");
  expect(client.microphoneError).toBe("Microphone permission was denied.");
  expect(log).toEqual(["GET /api/microphone"]);

  // The session is gone, so a new start opens a new one and clears the message.
  await act(async () => client.startBrowserMicrophone());
  expect(sessions).toHaveLength(2);
  expect(client.microphoneError).toBeNull();
  expect(client.browserMicrophoneState).toBe("requesting");
});

test("another source that takes over ends the capture with its message", async () => {
  await mount();
  await act(async () => client.startBrowserMicrophone());
  await act(async () => sessions[0]!.options.onStreaming?.());
  respond = () => ok(CLIP);
  await act(async () =>
    sessions[0]!.options.onEnd?.({
      reason: "replaced",
      error: "Browser microphone stopped because another source took over.",
    }),
  );
  expect(client.browserMicrophoneState).toBe("idle");
  expect(client.microphoneError).toBe(
    "Browser microphone stopped because another source took over.",
  );
  expect(client.microphone?.source).toEqual(CLIP);
});

test("a stop on the backend ends the capture without an error", async () => {
  await mount();
  await act(async () => client.startBrowserMicrophone());
  await act(async () => sessions[0]!.options.onStreaming?.());
  await act(async () => sessions[0]!.options.onEnd?.({ reason: "stopped", error: null }));
  expect(client.browserMicrophoneState).toBe("idle");
  expect(client.microphoneError).toBeNull();
});

test("a backend error during capture shows and keeps the stream", async () => {
  await mount();
  await act(async () => client.startBrowserMicrophone());
  await act(async () => sessions[0]!.options.onStreaming?.());
  await act(async () => sessions[0]!.options.onError?.("bad frame"));
  expect(client.microphoneError).toBe("bad frame");
  expect(client.browserMicrophoneState).toBe("streaming");
  expect(sessions[0]!.stops).toBe(0);
});

test("a read that started before a socket status never replaces it", async () => {
  await mount();
  await act(async () => client.startBrowserMicrophone());
  const read = deferred<Response>();
  respond = () => read.promise;
  await act(async () => polls[0]!());
  await act(async () =>
    sessions[0]!.options.onStatus?.({
      supported: true,
      status: { supported: true, stream: "streaming", source: LIVE, lastError: null },
    }),
  );
  await act(async () => read.resolve(ok(SILENCE)));
  expect(client.microphone?.source).toEqual(LIVE);
});

test("an upload keeps live browser capture running until the server accepts it", async () => {
  await mount();
  await act(async () => client.startBrowserMicrophone());
  await act(async () => sessions[0]!.options.onStreaming?.());
  await act(async () =>
    sessions[0]!.options.onStatus?.({
      supported: true,
      status: { supported: true, stream: "streaming", source: LIVE, lastError: null },
    }),
  );
  log.length = 0;
  const upload = deferred<Response>();
  respond = (call) => (call.method === "GET" ? ok(LIVE) : upload.promise);

  await act(async () => client.setMicrophoneAudio(new Blob(["x"]), { label: "clip.wav" }));
  // Established live capture stays active while the file uploads and decodes.
  expect(log).toEqual(["POST /api/microphone/audio"]);
  expect(sessions[0]!.stops).toBe(0);
  expect(client.browserMicrophoneState).toBe("streaming");

  await act(async () => upload.resolve(ok(CLIP)));
  expect(log).toEqual(["POST /api/microphone/audio", "stop"]);
  expect(sessions[0]!.stops).toBe(1);
  expect(client.browserMicrophoneState).toBe("idle");
  expect(client.microphone?.source).toEqual(CLIP);
  expect(client.microphoneError).toBeNull();
});

test("a rejected upload leaves live browser capture active", async () => {
  await mount();
  await act(async () => client.startBrowserMicrophone());
  await act(async () => sessions[0]!.options.onStreaming?.());
  await act(async () =>
    sessions[0]!.options.onStatus?.({
      supported: true,
      status: { supported: true, stream: "streaming", source: LIVE, lastError: null },
    }),
  );
  respond = (call) =>
    call.method === "GET"
      ? ok(LIVE)
      : Response.json(
          { ok: false, error: "audio clip is longer than 10 minutes" },
          { status: 400 },
        );

  await act(async () => client.setMicrophoneAudio(new Blob(["x"]), { label: "too-long.wav" }));
  expect(sessions[0]!.stops).toBe(0);
  expect(client.browserMicrophoneState).toBe("streaming");
  expect(client.microphone?.source).toEqual(LIVE);
  expect(client.microphoneError).toBe("audio clip is longer than 10 minutes");

  // Network failure during upload also keeps live browser capture active.
  respond = (call) => {
    if (call.method === "GET") return ok(LIVE);
    throw new TypeError("network");
  };
  await act(async () => client.setMicrophoneAudio(new Blob(["x"]), { label: "retry.wav" }));
  expect(sessions[0]!.stops).toBe(0);
  expect(client.browserMicrophoneState).toBe("streaming");
  expect(client.microphoneError).toBe("Microphone update failed");
});

test("server replacement triggered by our own upload does not surface a takeover error", async () => {
  await mount();
  await act(async () => client.startBrowserMicrophone());
  await act(async () => sessions[0]!.options.onStreaming?.());
  const upload = deferred<Response>();
  respond = (call) => (call.method === "GET" ? ok(CLIP) : upload.promise);

  await act(async () => client.setMicrophoneAudio(new Blob(["x"]), { label: "clip.wav" }));
  // The server's injector.play() sends mic-stopped: replaced before the HTTP 200 body arrives.
  await act(async () =>
    sessions[0]!.options.onEnd?.({
      reason: "replaced",
      error: "Browser microphone stopped because another source took over.",
    }),
  );
  expect(client.browserMicrophoneState).toBe("idle");
  expect(client.microphoneError).toBeNull();

  await act(async () => upload.resolve(ok(CLIP)));
  expect(client.microphone?.source).toEqual(CLIP);
  expect(client.microphoneError).toBeNull();
});

test("an upload still cancels a pending permission request immediately", async () => {
  await mount();
  await act(async () => client.startBrowserMicrophone());
  expect(client.browserMicrophoneState).toBe("requesting");
  log.length = 0;
  respond = () => ok(CLIP);
  await act(async () => client.setMicrophoneAudio(new Blob(["x"]), { label: "clip.wav" }));
  expect(log).toEqual(["stop", "POST /api/microphone/audio"]);
  expect(sessions[0]!.stops).toBe(1);
  expect(client.browserMicrophoneState).toBe("idle");
  expect(client.microphone?.source).toEqual(CLIP);
});

test("a clear stops browser capture first", async () => {
  await mount();
  await act(async () => client.startBrowserMicrophone());
  log.length = 0;
  await act(async () => client.clearMicrophoneAudio());
  expect(log).toEqual(["stop", "DELETE /api/microphone/audio"]);
  expect(client.browserMicrophoneState).toBe("idle");
});

test("a loop change and a replay keep browser capture", async () => {
  await mount();
  await act(async () => client.startBrowserMicrophone());
  await act(async () => client.setMicrophoneLoop(true));
  await act(async () => client.replayMicrophoneAudio());
  expect(sessions[0]!.stops).toBe(0);
  expect(client.browserMicrophoneState).toBe("requesting");
});

test("a device switch stops the capture and ignores the old device", async () => {
  await mount();
  await act(async () => client.startBrowserMicrophone());
  const old = sessions[0]!;
  await act(async () => old.options.onStreaming?.());
  const write = deferred<Response>();
  respond = (call) => (call.method === "GET" ? ok(SILENCE) : write.promise);
  await act(async () => client.setMicrophoneLoop(true));
  expect(client.microphonePending).toBe(true);

  respond = (call) =>
    call.url.searchParams.get("device") === "emulator-5556" ? ok(SILENCE) : write.promise;
  await update({ device: "emulator-5556" });
  expect(old.stops).toBe(1);
  expect(client.browserMicrophoneState).toBe("idle");
  expect(client.microphonePending).toBe(false);
  expect(client.microphone?.source).toEqual({ kind: "silence" });

  // Late answers and callbacks of the old device change nothing.
  await act(async () => write.resolve(ok(CLIP)));
  await act(async () => {
    old.options.onStreaming?.();
    old.options.onError?.("late");
    old.options.onStatus?.({
      supported: true,
      status: { supported: true, stream: "streaming", source: LIVE, lastError: null },
    });
    old.options.onEnd?.({ reason: "failed", error: "late" });
  });
  expect(client.browserMicrophoneState).toBe("idle");
  expect(client.microphoneError).toBeNull();
  expect(client.microphone?.source).toEqual({ kind: "silence" });

  // The new device can capture.
  await act(async () => client.startBrowserMicrophone());
  expect(sessions).toHaveLength(2);
  expect(sessions[1]!.options.device).toBe("emulator-5556");
});

test("a read of the old device that lands after a switch is ignored", async () => {
  respond = () => ok(CLIP);
  await mount();
  const read = deferred<Response>();
  respond = (call) =>
    call.url.searchParams.get("device") === "emulator-5554" ? read.promise : ok(SILENCE);
  await act(async () => polls[0]!());
  await update({ device: "emulator-5556" });
  expect(calls[1]!.init?.signal?.aborted).toBe(true);
  await act(async () => read.resolve(ok(LIVE)));
  expect(client.microphone?.source).toEqual({ kind: "silence" });
});

test("a client that goes inactive stops the capture", async () => {
  await mount();
  await act(async () => client.startBrowserMicrophone());
  await update({ active: false });
  expect(sessions[0]!.stops).toBe(1);
  expect(client.browserMicrophoneState).toBe("idle");
  expect(client.microphone).toBeNull();
  expect(client.microphoneSupported).toBe(false);
});

test("a token change stops the capture", async () => {
  await mount();
  await act(async () => client.startBrowserMicrophone());
  await update({ token: "next" });
  expect(sessions[0]!.stops).toBe(1);
  expect(client.browserMicrophoneState).toBe("idle");
});

test("an unmount stops the capture", async () => {
  await mount();
  await act(async () => client.startBrowserMicrophone());
  await act(async () => renderer!.unmount());
  renderer = undefined;
  expect(sessions[0]!.stops).toBe(1);
});

test("a start from a stale render does not open the old device's microphone", async () => {
  await mount();
  const stale = client.startBrowserMicrophone;
  await update({ device: "emulator-5556" });
  await act(async () => stale());
  expect(sessions).toHaveLength(0);
  expect(client.browserMicrophoneState).toBe("idle");
});

test("saved start and HTTP callbacks do nothing after unmount", async () => {
  await mount();
  const savedStart = client.startBrowserMicrophone;
  const savedClear = client.clearMicrophoneAudio;
  const savedSetAudio = client.setMicrophoneAudio;
  const callsBeforeUnmount = calls.length;
  await act(async () => renderer!.unmount());
  renderer = undefined;

  await act(async () => {
    savedStart();
    savedClear();
    savedSetAudio(new Blob([new Uint8Array([1, 2])]), { label: "late" });
  });
  expect(sessions).toHaveLength(0);
  expect(calls.length).toBe(callsBeforeUnmount);
});

test("a saved stopBrowserMicrophone from device A does not stop capture on device B", async () => {
  await mount();
  const stopDeviceA = client.stopBrowserMicrophone;
  await update({ device: "emulator-5556" });
  await act(async () => client.startBrowserMicrophone());
  expect(sessions).toHaveLength(1);
  expect(sessions[0]!.options.device).toBe("emulator-5556");

  await act(async () => stopDeviceA());
  expect(sessions[0]!.stops).toBe(0);
  expect(client.browserMicrophoneState).toBe("requesting");

  await act(async () => client.stopBrowserMicrophone());
  expect(sessions[0]!.stops).toBe(1);
  expect(client.browserMicrophoneState).toBe("idle");
});

test("cancelling while requesting does not overwrite another client's live stream with silence", async () => {
  respond = () => ok(LIVE);
  await mount();
  expect(client.microphone?.source).toEqual(LIVE);

  // Start requesting (not yet streaming), then cancel with a deferred close.
  let closeCallback: (() => void) | undefined;
  const deferredStart = (options: BrowserMicrophoneSessionOptions) => {
    const session: FakeSession = {
      options,
      stops: 0,
      stop() {
        session.stops++;
        closeCallback = options.onClosed;
      },
    };
    sessions.push(session);
    return session;
  };
  await update({ startSession: deferredStart });
  await act(async () => client.startBrowserMicrophone());
  expect(client.browserMicrophoneState).toBe("requesting");

  await act(async () => client.stopBrowserMicrophone());
  expect(client.browserMicrophoneState).toBe("idle");
  // Other client's live stream stays visible instead of flashing silence.
  expect(client.microphone?.source).toEqual(LIVE);
  await act(async () => closeCallback?.());
});

test("deferred onClosed refreshes once closed and ignores stale closes after a newer start", async () => {
  const closeCallbacks: Array<(() => void) | undefined> = [];
  const deferredStart = (options: BrowserMicrophoneSessionOptions) => {
    const session: FakeSession = {
      options,
      stops: 0,
      stop() {
        log.push("stop");
        session.stops++;
        closeCallbacks.push(options.onClosed);
      },
    };
    sessions.push(session);
    return session;
  };
  await mount({ startSession: deferredStart });
  await act(async () => client.startBrowserMicrophone());
  await act(async () => sessions[0]!.options.onStreaming?.());
  log.length = 0;

  // Stop without closing yet: no refresh GET until onClosed fires.
  await act(async () => client.stopBrowserMicrophone());
  expect(log).toEqual(["stop"]);

  // A new capture starts before the old socket closes: the old onClosed must NOT trigger a GET.
  await act(async () => client.startBrowserMicrophone());
  log.length = 0;
  await act(async () => closeCallbacks[0]?.());
  expect(log).toEqual([]);

  // Stopping the second session and firing its onClosed triggers exactly one refresh GET.
  await act(async () => client.stopBrowserMicrophone());
  expect(log).toEqual(["stop"]);
  await act(async () => closeCallbacks[1]?.());
  expect(log).toEqual(["stop", "GET /api/microphone"]);
});

test("reconciles status when an upload hits a network error after onEnd('replaced') was suppressed", async () => {
  await mount();
  await act(async () => client.startBrowserMicrophone());
  await act(async () => sessions[0]!.options.onStreaming?.());
  await act(async () =>
    sessions[0]!.options.onStatus?.({
      supported: true,
      status: { supported: true, stream: "streaming", source: LIVE, lastError: null },
    }),
  );

  const pendingUpload = deferred<Response>();
  respond = (call) => (call.method === "POST" ? pendingUpload.promise : ok(CLIP));
  log.length = 0;
  await act(async () => client.setMicrophoneAudio(new Blob(["wav"]), { label: "upload.wav" }));

  // Another client replaces our stream while the upload is in flight -> onEnd suppresses refresh.
  await act(async () => sessions[0]!.options.onEnd?.({ reason: "replaced", error: "replaced" }));
  expect(client.browserMicrophoneState).toBe("idle");
  expect(log).toEqual(["POST /api/microphone/audio"]);

  // Upload then fails with a network error -> hook must refresh to pick up the new source.
  await act(async () => pendingUpload.reject(new Error("offline")));
  expect(client.microphoneError).toBe("Microphone update failed");
  expect(log).toEqual(["POST /api/microphone/audio", "GET /api/microphone"]);
  expect(client.microphone?.source).toEqual(CLIP);
});

test("keeps a backend busy error when followed by mic-stopped('stopped')", async () => {
  const busyError =
    "Only one Hub can send microphone audio to this emulator. Another Hub is already connected.";
  respond = () =>
    Response.json({
      ok: true,
      microphone: { ...microphone(SILENCE), lastError: busyError },
    });
  await mount();
  await act(async () => client.startBrowserMicrophone());
  await act(async () => sessions[0]!.options.onStreaming?.());
  await act(async () => {
    sessions[0]!.options.onError?.(busyError);
    sessions[0]!.options.onEnd?.({ reason: "stopped", error: null });
  });
  expect(client.browserMicrophoneState).toBe("idle");
  expect(client.microphoneError).toBe(busyError);
});

test("saved callbacks stay invalid after switching A → B → A with the same token", async () => {
  await mount({ device: "emulator-5554", token: "secret" });
  const savedStartA = client.startBrowserMicrophone;
  const savedStopA = client.stopBrowserMicrophone;
  const savedClearA = client.clearMicrophoneAudio;
  const savedSetAudioA = client.setMicrophoneAudio;

  await update({ device: "emulator-5556", token: "secret" });
  await update({ device: "emulator-5554", token: "secret" });

  // Stale start and write callbacks from the first A connection must do nothing.
  await act(async () => {
    savedStartA();
    savedClearA();
    savedSetAudioA(new Blob(["wav"]), { label: "stale.wav" });
  });
  expect(sessions).toHaveLength(0);
  expect(writes()).toHaveLength(0);
  expect(client.browserMicrophoneState).toBe("idle");

  // Start a new capture on the returned A connection; stale stop from first A must not stop it.
  await act(async () => client.startBrowserMicrophone());
  expect(sessions).toHaveLength(1);
  expect(client.browserMicrophoneState).toBe("requesting");

  await act(async () => savedStopA());
  expect(sessions[0]!.stops).toBe(0);
  expect(client.browserMicrophoneState).toBe("requesting");

  // Current stop callback still stops the active capture.
  await act(async () => client.stopBrowserMicrophone());
  expect(sessions[0]!.stops).toBe(1);
  expect(client.browserMicrophoneState).toBe("idle");
});

test("preserves startBrowserMicrophone called from a child's mount effect", async () => {
  await mount({
    onChildMount: (mic) => {
      mic.startBrowserMicrophone();
    },
  });

  expect(sessions).toHaveLength(1);
  expect(client.browserMicrophoneState).toBe("requesting");

  // A duplicate start is ignored while the mount-started request is active.
  await act(async () => client.startBrowserMicrophone());
  expect(sessions).toHaveLength(1);

  // Lifecycle callbacks on the mount-started session still apply normally.
  await act(async () => sessions[0]!.options.onStreaming?.());
  expect(client.browserMicrophoneState).toBe("streaming");

  await act(async () => client.stopBrowserMicrophone());
  expect(sessions[0]!.stops).toBe(1);
  expect(client.browserMicrophoneState).toBe("idle");
});

test("preserves setMicrophoneAudio called from a child's mount effect", async () => {
  const upload = deferred<Response>();
  respond = (call) => (call.method === "POST" ? upload.promise : ok(SILENCE));

  await mount({
    onChildMount: (mic) => {
      mic.setMicrophoneAudio(new Blob(["RIFF"], { type: "audio/wav" }), { label: "mount.wav" });
    },
  });

  expect(writes()).toHaveLength(1);
  expect(client.microphonePending).toBe(true);
  expect(client.microphone?.source).not.toEqual(CLIP);

  await act(async () => upload.resolve(ok(CLIP)));
  expect(client.microphonePending).toBe(false);
  expect(client.microphone?.source).toEqual(CLIP);
  expect(client.microphoneError).toBeNull();
});

test("preserves startBrowserMicrophone called from a child's effect on a device switch", async () => {
  await mount({
    device: "emulator-5554",
    onChildDeviceEffect: (mic, device) => {
      if (device === "emulator-5556") {
        mic.startBrowserMicrophone();
      }
    },
  });
  await act(async () => client.startBrowserMicrophone());
  expect(sessions).toHaveLength(1);
  expect(sessions[0]!.options.device).toBe("emulator-5554");

  await update({
    device: "emulator-5556",
    onChildDeviceEffect: (mic, device) => {
      if (device === "emulator-5556") {
        mic.startBrowserMicrophone();
      }
    },
  });

  expect(sessions[0]!.stops).toBe(1);
  expect(sessions).toHaveLength(2);
  expect(sessions[1]!.options.device).toBe("emulator-5556");
  expect(client.browserMicrophoneState).toBe("requesting");
});

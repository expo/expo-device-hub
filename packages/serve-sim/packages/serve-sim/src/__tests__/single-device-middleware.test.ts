import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { existsSync } from "fs";
import { join } from "path";
import WebSocket from "ws";
import * as appDetails from "../foreground-app-details";
import * as deviceModule from "../device";
import * as egressModule from "../egress";
import { foregroundTracker, type ForegroundApp } from "../foreground-tracker";
import { simMiddleware } from "../middleware";
import { servePreview, type PreviewServer } from "../runtime";
import { freePortAsync, recordState, useTempStateDir } from "./helpers";

const DEVICE = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA";
const OTHER = "BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB";
const TOKEN = "single-device-test";
let server: PreviewServer;
let origin: string;
let stateDirectory: ReturnType<typeof useTempStateDir>;

beforeAll(async () => {
  stateDirectory = useTempStateDir();
  const port = await freePortAsync();
  origin = `http://127.0.0.1:${port}`;
  server = await servePreview({
    port,
    host: "127.0.0.1",
    middleware: simMiddleware({
      basePath: "/",
      singleDevice: DEVICE,
      execToken: TOKEN,
    }),
  });
});
afterAll(() => {
  server?.stop(true);
  stateDirectory.restore();
});

test("rejects query, helper-path, lifecycle, and WebKit escapes before device work", async () => {
  for (const path of [
    `/api?device=${OTHER}`,
    `/api?device=${DEVICE}&device=${OTHER}`,
    `/helper/${OTHER}/config`,
    `/helper/${OTHER}/mic/status`,
    `/helper/config?device=${OTHER}`,
    `/helper/stream.mjpeg?device=${DEVICE}&device=${OTHER}`,
    "/devtools",
    "/devtools/page/foreign",
    "/api?device=booted",
  ]) {
    const response = await fetch(origin + path);
    expect(response.status).toBe(403);
    await response.text();
  }
  for (const action of ["start", "shutdown"]) {
    const response = await fetch(`${origin}/grid/api/${action}`, {
      method: "POST",
      body: JSON.stringify({ udid: OTHER }),
    });
    expect(response.status).toBe(403);
    await response.text();
  }
});

test("lifecycle routes share body validation and refusal responses", async () => {
  for (const action of ["start", "shutdown"]) {
    for (const body of [
      "{",
      "null",
      "{}",
      JSON.stringify({ udid: "booted" }),
      JSON.stringify({ udid: [OTHER] }),
    ]) {
      const response = await fetch(`${origin}/grid/api/${action}`, { method: "POST", body });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ ok: false, error: "Invalid or missing udid" });
    }
    const response = await fetch(`${origin}/grid/api/${action}`, {
      method: "POST",
      body: JSON.stringify({ udid: OTHER }),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      ok: false,
      error: "Device is outside this single-device session.",
    });
  }
});

test("allows observational requests with no target or the pinned target", async () => {
  for (const query of ["", `?device=${DEVICE.toLowerCase()}`]) {
    const response = await fetch(`${origin}/api/event-log${query}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ events: [] });
  }
});

test("control messages and SSE subscriptions cannot escape the policy", async () => {
  const ws = new WebSocket(`${origin.replace("http:", "ws:")}/exec-ws`, [
    `serve-sim.token.${TOKEN}`,
  ]);
  const replies: Record<string, unknown>[] = [];
  const complete = new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("control replies timed out")), 5000);
    ws.on("error", reject);
    ws.on("message", (raw) => {
      const reply = JSON.parse(String(raw));
      if (reply.ready) {
        ws.send(JSON.stringify({ id: 1, action: "server.detach", params: { udid: DEVICE } }));
        ws.send(
          JSON.stringify({
            id: 2,
            action: "capture.reboot",
            params: { udid: OTHER, enabled: true },
          }),
        );
        ws.send(
          JSON.stringify({ id: 3, ui: { device: OTHER, option: "appearance", value: "dark" } }),
        );
        ws.send(JSON.stringify({ sub: 4, path: `/api/event-log/events?device=${OTHER}` }));
        return;
      }
      replies.push(reply);
      if (replies.length === 4) {
        clearTimeout(timeout);
        resolve();
      }
    });
  });
  try {
    await complete;
    for (const reply of replies) expect(reply.error ?? reply.end).toBeTruthy();
    expect(
      replies.filter((r) => r.id).every((r) => String(r.error).includes("single-device")),
    ).toBe(true);
  } finally {
    ws.terminate();
  }
});

test("embedded HID sockets refuse another device", () => {
  let closed = false;
  const ws = {
    on() {},
    close() {
      closed = true;
    },
  };
  const middleware = simMiddleware({ basePath: "/sim", singleDevice: DEVICE });
  expect(
    middleware.handleWebSocket?.(
      new Request(`http://localhost/sim/helper/${OTHER}/ws`, {
        headers: { host: "localhost" },
      }),
      ws as any,
    ),
  ).toBe(true);
  expect(closed).toBe(true);
});

test("single-device mode preserves the preview's authentication gate", async () => {
  const middleware = simMiddleware({
    basePath: "/sim",
    singleDevice: DEVICE,
    execToken: TOKEN,
    requirePreviewToken: true,
  });
  try {
    const refused = await middleware(new Request("http://localhost/sim/api/event-log"));
    expect(refused?.status).toBe(401);
    await refused?.text();
    const allowed = await middleware(
      new Request("http://localhost/sim/api/event-log", {
        headers: { authorization: `Bearer ${TOKEN}` },
      }),
    );
    expect(allowed?.status).toBe(200);
    await allowed?.text();
  } finally {
    await middleware.dispose();
  }
});

test("the pinned preview and state feed recover when a lowercase helper reconnects", async () => {
  const abort = new AbortController();
  const events = await fetch(`${origin}/api/events`, { signal: abort.signal });
  const reader = events.body!.getReader();
  let buffered = "";
  const nextConfig = async () => {
    for (;;) {
      const end = buffered.indexOf("\n\n");
      if (end >= 0) {
        const message = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        const data = message.split("\n").find((line) => line.startsWith("data: "));
        if (data) return JSON.parse(data.slice(6));
      } else {
        const { done, value } = await reader.read();
        if (done) throw new Error("State feed closed before the next configuration");
        buffered += new TextDecoder().decode(value);
      }
    }
  };
  let remove = () => {};
  try {
    expect(await nextConfig()).toBeNull();
    remove = recordState(DEVICE.toLowerCase(), process.pid, 1);
    expect((await nextConfig())?.singleDevice).toBe(DEVICE);
    const attached = await (await fetch(`${origin}/api`)).json();
    expect(attached?.device.toUpperCase()).toBe(DEVICE);
    remove();
    expect(await nextConfig()).toBeNull();
    expect(await (await fetch(`${origin}/api`)).json()).toBeNull();
    remove = recordState(DEVICE.toLowerCase(), process.pid, 2);
    expect((await nextConfig())?.port).toBe(2);
    const reconnected = await (await fetch(`${origin}/api`)).json();
    expect(reconnected?.device.toUpperCase()).toBe(DEVICE);
    expect(reconnected?.singleDevice).toBe(DEVICE);
    expect((await fetch(`${origin}/api?device=${OTHER}`)).status).toBe(403);
  } finally {
    remove();
    abort.abort();
    await reader.cancel().catch(() => {});
  }
});

test("appstate clears foreground immediately and drops old app metadata", async () => {
  const remove = recordState(DEVICE, process.pid, 1);
  let foreground!: (app: ForegroundApp | null) => void;
  const subscribe = spyOn(foregroundTracker, "subscribe").mockImplementation((_udid, listener) => {
    foreground = listener!;
    return { unsubscribe() {} };
  });
  const lookupStarted = Promise.withResolvers<void>();
  const finishLookup = Promise.withResolvers<void>();
  const lookupFinished = Promise.withResolvers<void>();
  let lookups = 0;
  const describe = spyOn(appDetails, "foregroundAppEvents").mockImplementation(
    async function* (_udid, app) {
      if (++lookups === 1) {
        try {
          lookupStarted.resolve();
          await finishLookup.promise;
          yield { ...app, isReactNative: false, label: "Stale app" };
        } finally {
          lookupFinished.resolve();
        }
      } else {
        yield { ...app, isReactNative: false, label: "Current app" };
      }
    },
  );
  const abort = new AbortController();
  try {
    const response = await fetch(`${origin}/appstate`, {
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(2_000)]),
    });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    let buffered = "";
    const nextEvent = async () => {
      for (;;) {
        const end = buffered.indexOf("\n\n");
        if (end < 0) {
          const { done, value } = await reader.read();
          if (done) throw new Error("App state stream ended");
          buffered += new TextDecoder().decode(value);
          continue;
        }
        const frame = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        if (frame.includes("data: ")) return frame;
      }
    };
    const clear = "event: foreground-clear\ndata: null";
    expect(await nextEvent()).toBe(clear);

    const app = { bundleId: "dev.expo.test", pid: 42 };
    foreground(app);
    await lookupStarted.promise;
    foreground(null);
    expect(await nextEvent()).toBe(clear);
    finishLookup.resolve();
    await lookupFinished.promise;

    foreground(app);
    expect(await nextEvent()).toBe(
      "data: " + JSON.stringify({ ...app, isReactNative: false, label: "Current app" }),
    );
  } finally {
    abort.abort();
    finishLookup.resolve();
    describe.mockRestore();
    subscribe.mockRestore();
    remove();
  }
});

test.each([
  { stage: "before boot", check: 1, boots: 0 },
  { stage: "before publication", check: 3, boots: 1 },
])(
  "stopping during grid verification $stage returns 503 without publishing state",
  async ({ check, boots }) => {
    const middleware = simMiddleware({
      basePath: "/",
      singleDevice: DEVICE,
      execToken: TOKEN,
      clipboard: false,
    });
    const startServer = await servePreview({
      port: 0,
      host: "127.0.0.1",
      middleware,
    });
    let checkCalls = 0;
    const reachedCheck = Promise.withResolvers<void>();
    const resumeCheck = Promise.withResolvers<void>();
    const bootSpy = spyOn(deviceModule, "bootDevice").mockResolvedValue(undefined);
    const egressSpy = spyOn(egressModule, "checkResidentEgressBoot").mockImplementation(
      async () => {
        checkCalls += 1;
        if (checkCalls === check) {
          reachedCheck.resolve();
          await resumeCheck.promise;
        }
        return { pid: 100, startedAt: "boot-1" };
      },
    );
    try {
      const startOrigin = `http://127.0.0.1:${startServer.port}`;
      const responsePromise = fetch(`${startOrigin}/grid/api/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ udid: DEVICE }),
      });
      await reachedCheck.promise;
      middleware.stopAdmitting();
      resumeCheck.resolve();

      const response = await responsePromise;
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        ok: false,
        error: "The Simulator session is stopping",
      });
      expect(bootSpy).toHaveBeenCalledTimes(boots);
      expect(existsSync(join(stateDirectory.dir, `server-${DEVICE}.json`))).toBe(false);
    } finally {
      resumeCheck.resolve();
      bootSpy.mockRestore();
      egressSpy.mockRestore();
      await middleware.dispose();
      startServer.stop(true);
    }
  },
);

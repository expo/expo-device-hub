import { afterEach, expect, test } from "bun:test";
import { useLayoutEffect } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import { DeviceClientProvider, useDeviceClientSelector } from "../DeviceClientProvider";
import { WS_MSG_INPUT_ADMITTED } from "../input-protocol";
import type { DeviceClient } from "../types";
import { useDeviceClient } from "../useDeviceClient";
import { useDeviceScreenClient } from "../useDeviceScreenClient";
import { Peer, Video } from "./screen-test-media";
import { createGlobalStubs } from "./test-globals";

const { stubGlobal, restoreGlobals } = createGlobalStubs();
let renderer: ReactTestRenderer | undefined;

afterEach(async () => {
  if (renderer) await act(async () => renderer?.unmount());
  renderer = undefined;
  Peer.instances = [];
  restoreGlobals();
});

function stubDeviceEnvironment() {
  const baseUrl = "https://hub.test";
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stubGlobal("window", {
    location: new URL(baseUrl),
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
  });
  stubGlobal("document", Object.assign(new EventTarget(), { hidden: false }));
  stubGlobal("RTCPeerConnection", Peer);
  stubGlobal("RTCRtpReceiver", { getCapabilities: () => null });
  const sources: Source[] = [];
  class Source extends EventTarget {
    closed = false;
    onmessage?: (event: { data: string }) => void;
    constructor() {
      super();
      sources.push(this);
    }
    close() {
      this.closed = true;
    }
  }
  stubGlobal("EventSource", Source);
  const sockets: Socket[] = [];
  class Socket {
    static OPEN = 1;
    readyState = 1;
    sent: (string | ArrayBuffer)[] = [];
    onopen?: () => void;
    onmessage?: (event: { data: string | ArrayBuffer }) => void;
    constructor(readonly url: string) {
      sockets.push(this);
      queueMicrotask(() => {
        this.onopen?.();
        if (url.endsWith("/exec-ws")) this.onmessage?.({ data: '{"ready":true}' });
      });
    }
    send(data: string | ArrayBuffer) {
      this.sent.push(data);
    }
    close() {
      this.readyState = 3;
    }
  }
  stubGlobal("WebSocket", Socket);
  return { baseUrl, sources, sockets };
}

test.each(["ios", "android"] as const)(
  "%s: screenOnly keeps video and input alive while inspector subscriptions change",
  async (platform) => {
    const { baseUrl, sources, sockets } = stubDeviceEnvironment();
    const requests: string[] = [];
    let releaseDiscovery!: () => void;
    const discovery = new Promise<void>((resolve) => {
      releaseDiscovery = resolve;
    });
    stubGlobal("fetch", async (url: string) => {
      const path = new URL(url).pathname;
      requests.push(path);
      if (path === "/api") {
        await discovery;
        const stream = {
          transport: "webrtc",
          codec: "h264",
          iceServers: [],
          iceTransportPolicy: "all",
        };
        return Response.json(
          platform === "ios"
            ? {
                device: "DEVICE-A",
                url: baseUrl + "/helper/DEVICE-A",
                chrome: { identifier: "phone17pro", screen: { width: 402, height: 874 } },
                execToken: "test-token",
                inputAdmission: true,
                streamSettings: stream,
                streamSettingsEndpoint: "/stream-settings",
                metricsEndpoint: "/metrics",
                appStateEndpoint: "/appstate",
              }
            : { stream, size: { width: 360, height: 720 } },
        );
      }
      if (path.endsWith("/webrtc/offer")) return Response.json({ type: "answer", sdp: "answer" });
      return Response.json({}, { status: 404 });
    });

    const video = new Video(true);
    const statuses: string[] = [];
    let client!: DeviceClient;
    let screen!: ReturnType<typeof useDeviceScreenClient>;
    function Screen() {
      client = useDeviceClient();
      screen = useDeviceScreenClient();
      const { attachVideo, status } = screen;
      useLayoutEffect(() => {
        statuses.push(status);
      }, [status]);
      useLayoutEffect(() => {
        attachVideo(video as unknown as HTMLVideoElement);
        return () => attachVideo(null);
      }, [attachVideo]);
      return null;
    }
    const tree = (screenOnly?: boolean) => (
      <DeviceClientProvider
        platform={platform}
        options={{ baseUrl, streamMode: "webrtc", screenOnly }}
      >
        <Screen />
      </DeviceClientProvider>
    );
    await act(async () => {
      renderer = create(tree(true));
    });
    const startup = platform === "ios" ? ["/api"] : ["/api", "/api/fold", "/api/stream-mode"];
    expect([...requests].sort()).toEqual(startup);
    expect(sources).toHaveLength(0);
    await act(async () => releaseDiscovery());
    const stream = { id: "test-stream" };
    await act(async () => Peer.instances[0]!.ontrack?.({ streams: [stream], track: {} }));
    await act(async () => video.frame());
    expect(screen.status).toBe("streaming");
    expect(screen.framePresented).toBe(true);
    // The initial Android size report can trigger another fold read.
    expect([...new Set(requests.filter((path) => !path.endsWith("/webrtc/offer")))].sort()).toEqual(
      startup,
    );
    expect(sources).toHaveLength(0);
    expect(client.deviceSettingsStatus).toBe("idle");
    expect(client.activityStatus).toBe("idle");
    expect(client.capabilities.deviceSettings).toBe(false);
    expect(client.capabilities.activity).toBe(false);
    expect(client.capabilities.streamSettings).toBe(false);
    expect(client.capabilities.permissions).toBe(false);
    const input = sockets.find((socket) => !socket.url.endsWith("/exec-ws"))!;
    const sendTouch = screen.sendTouch;
    sendTouch({ phase: "begin", x: 0.5, y: 0.5 });
    if (platform === "ios") {
      const control = sockets.find((socket) => socket.url.endsWith("/exec-ws"))!;
      const messages = control.sent.map((data) => JSON.parse(String(data)));
      expect(messages.map((m) => m.path).filter(Boolean)).toEqual(["/api/events"]);
      expect(messages.some((m) => m.ui)).toBe(false);
      expect(input.sent).toHaveLength(0);
      await act(async () =>
        input.onmessage?.({ data: Uint8Array.of(WS_MSG_INPUT_ADMITTED).buffer }),
      );
      expect(input.sent.map((data) => new Uint8Array(data as ArrayBuffer)[0])).toEqual([
        0x0e, 0x03,
      ]);
    } else {
      expect(JSON.parse(String(input.sent.at(-1)))).toMatchObject({
        type: "touch",
        action: "down",
      });
    }

    await act(async () => renderer!.update(tree()));
    expect(client.capabilities.deviceSettings).toBe(true);
    expect(client.capabilities.activity).toBe(true);
    expect(sources).toHaveLength(1);
    expect(requests).toContain(platform === "ios" ? "/grid/api" : "/api/uimode");
    await act(async () => renderer!.update(tree(true)));
    expect(sources[0]!.closed).toBe(true);
    expect(client.activityStatus).toBe("idle");
    expect(client.deviceSettingsStatus).toBe("idle");
    expect(screen.sendTouch).toBe(sendTouch);
    const sent = input.sent.length;
    sendTouch({ phase: "end", x: 0.5, y: 0.5 });
    expect(input.sent).toHaveLength(sent + 1);
    expect(input.readyState).toBe(1);
    expect(Peer.instances).toHaveLength(1);
    expect(video.srcObject).toBe(stream);
    expect(screen.status).toBe("streaming");
    expect(statuses.slice(statuses.indexOf("streaming"))).toEqual(["streaming"]);
    expect(requests.filter((path) => path === "/api")).toHaveLength(1);
  },
);

async function mountInspector(platform: "ios" | "android") {
  let client!: DeviceClient;
  function Inspector() {
    client = useDeviceClientSelector((value) => value);
    return null;
  }
  const render = async (screenOnly: boolean, device = "DEVICE-A") => {
    const tree = (
      <DeviceClientProvider
        platform={platform}
        options={{ baseUrl: "https://hub.test", streamMode: "mjpeg", device, screenOnly }}
      >
        <Inspector />
      </DeviceClientProvider>
    );
    await act(async () => {
      if (renderer) renderer.update(tree);
      else renderer = create(tree);
    });
  };
  await render(false);
  return {
    get client() {
      return client;
    },
    render,
  };
}

async function mountIosApp() {
  const { baseUrl, sockets, sources } = stubDeviceEnvironment();
  stubGlobal("fetch", async (url: string) => {
    if (new URL(url).pathname === "/api")
      return Response.json({
        device: "DEVICE-A",
        url: baseUrl + "/helper/DEVICE-A",
        execToken: "test-token",
        appStateEndpoint: "/appstate",
      });
    return Response.json({}, { status: 404 });
  });
  const hub = await mountInspector("ios");
  const control = sockets.find((socket) => socket.url.endsWith("/exec-ws"))!;
  const actions = () =>
    control.sent.map((data) => JSON.parse(String(data))).filter((message) => message.action);
  const foreground = () =>
    act(async () => sources.at(-1)!.onmessage?.({ data: '{"bundleId":"com.example.foreground"}' }));
  const reply = (id: number, stdout: string) =>
    act(async () => control.onmessage?.({ data: JSON.stringify({ id, exitCode: 0, stdout }) }));
  return { hub, control, sources, actions, foreground, reply };
}

test("iOS stops foreground lookups on close and retries the same app on reopen", async () => {
  const { hub, control, sources, actions, foreground, reply } = await mountIosApp();
  await foreground();
  expect(actions().map((message) => message.action)).toEqual(["app.container"]);
  await hub.render(true);
  expect(sources[0]!.closed).toBe(true);
  await reply(actions()[0].id, "/path/MyApp.app");
  expect(actions()).toHaveLength(1);

  await hub.render(false);
  await foreground();
  expect(actions()[1].action).toBe("app.container");
  await reply(actions()[1].id, "/path/MyApp.app");
  expect(actions()[2].action).toBe("app.infoPlist");
  await reply(actions()[2].id, '{"CFBundleIconFile":"Icon"}');
  expect(actions()[3].action).toBe("app.iconPath");
  await hub.render(true);
  await reply(actions()[3].id, "/path/MyApp.app/Icon.png");
  expect(actions()).toHaveLength(4);
  expect(control.readyState).toBe(1);
});

test("iOS accepts the pending grant's own readback after reopening the inspector", async () => {
  const { hub, actions, foreground, reply } = await mountIosApp();
  const lists = () => actions().filter((message) => message.action === "permissions.list");
  const rows = (state: string) =>
    JSON.stringify({ permissions: [{ id: "camera", label: "Camera", state }] });
  await foreground();
  await act(async () => hub.client.refreshPermissions());
  await reply(lists()[0].id, rows("denied"));
  await act(async () => hub.client.setPermission("camera", "grant"));
  const grant = actions().find((message) => message.action === "permissions.set");
  await hub.render(true);
  expect(hub.client.capabilities.permissions).toBe(false);
  await hub.render(false);
  await foreground();
  expect(hub.client.permissionsPending.has("camera")).toBe(true);
  await reply(grant.id, "");
  await reply(lists()[1].id, rows("granted"));
  expect(lists()).toHaveLength(2);
  expect(hub.client.permissionsPending.size).toBe(0);
  expect(hub.client.permissions?.[0]?.state).toBe("granted");
});

for (const success of [true, false]) {
  test(`Android ${success ? "keeps the grant readback" : "defers failed grant recovery"} across inspector toggles`, async () => {
    stubDeviceEnvironment();
    let finish!: (response: Response) => void;
    let lists = 0;
    stubGlobal("fetch", async (url: string) => {
      const path = new URL(url).pathname;
      if (path === "/api/foreground")
        return Response.json({ ok: true, app: { packageName: "com.example.app" } });
      if (path === "/api/apps/grant")
        return new Promise<Response>((resolve) => {
          finish = resolve;
        });
      if (path === "/api/apps/permissions") {
        lists++;
        return Response.json({
          ok: true,
          permissions: [{ name: "camera", granted: lists > 1 && success }],
        });
      }
      return Response.json({}, { status: 404 });
    });
    const hub = await mountInspector("android");
    await act(async () => hub.client.refreshPermissions());
    expect(hub.client.permissions?.[0]?.state).toBe("denied");
    await act(async () => hub.client.setPermission("camera", "grant"));
    await hub.render(true);
    expect(hub.client.capabilities.permissions).toBe(false);
    expect(hub.client.permissions).toBeNull();
    if (success) {
      await hub.render(false);
      expect(hub.client.permissionsPending.has("camera")).toBe(true);
      await act(async () => finish(Response.json({ ok: true })));
    } else {
      await act(async () => finish(Response.json({ error: "grant failed" }, { status: 502 })));
      expect(lists).toBe(1);
      await hub.render(false);
    }
    expect(lists).toBe(2);
    expect(hub.client.permissions?.[0]?.state).toBe(success ? "granted" : "denied");
    expect(hub.client.permissionsPending.size).toBe(0);
    expect(hub.client.permissionsError).toBe(success ? null : "grant failed");
    await hub.render(true);
    await hub.render(false);
    expect(hub.client.permissions).toBeNull();
    expect(lists).toBe(2);
  });
}

test("iOS retains a confirmed location and serializes changes for the same simulator", async () => {
  const { baseUrl, sockets } = stubDeviceEnvironment();
  stubGlobal("fetch", async (url: string) => {
    const { pathname, searchParams } = new URL(url);
    const device = searchParams.get("device");
    if (pathname === "/api")
      return Response.json({ device, url: baseUrl + "/helper/" + device, execToken: "test-token" });
    return Response.json({}, { status: 404 });
  });
  const hub = await mountInspector("ios");
  const control = sockets.find((socket) => socket.url.endsWith("/exec-ws"))!;
  const actions = () =>
    control.sent.map((data) => JSON.parse(String(data))).filter((message) => message.action);
  const fix = { latitude: 1, longitude: 2 };
  await act(async () => hub.client.setLocation(fix));
  expect(hub.client.locationPending).toBe(true);
  await hub.render(true);
  expect(hub.client.capabilities.location).toBe(false);
  await hub.render(false);
  await act(async () => hub.client.clearLocation());
  expect(actions().map((message) => message.action)).toEqual(["location.set"]);
  await act(async () =>
    control.onmessage?.({ data: JSON.stringify({ id: actions()[0].id, exitCode: 0 }) }),
  );
  expect(hub.client.locationPending).toBe(false);
  expect(hub.client.location).toEqual(fix);
  await hub.render(true);
  await act(async () => hub.client.clearLocation());
  expect(actions()).toHaveLength(1);
  await hub.render(false);
  expect(hub.client.location).toEqual(fix);
  await hub.render(false, "DEVICE-B");
  expect(hub.client.location).toBeNull();
});

test("Android keeps pending location and camera writes through fresh inspector reads", async () => {
  stubDeviceEnvironment();
  const writes: { path: string; finish: (response: Response) => void }[] = [];
  const camera = {
    supported: true,
    wiredAtLaunch: true,
    feeds: [{ facing: "front", placeholder: true, present: false }],
  };
  stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if (init?.method === "POST" || init?.method === "DELETE") {
      return new Promise<Response>((finish) => writes.push({ path, finish }));
    }
    if (path === "/api/camera") return Response.json({ ok: true, camera });
    if (path === "/api/location") return Response.json({ emulator: true, location: null });
    return Response.json({}, { status: 404 });
  });
  const hub = await mountInspector("android");
  const fix = { latitude: 1, longitude: 2 };
  const write = () =>
    act(async () => {
      hub.client.setLocation(fix);
      hub.client.clearCameraImage("front");
    });
  await write();
  await hub.render(true);
  expect(hub.client.capabilities.location).toBe(false);
  expect(hub.client.capabilities.camera).toBe(false);
  await write();
  await hub.render(false);
  expect(hub.client.locationPending).toBe(true);
  expect(hub.client.cameraPending.has("front")).toBe(true);
  await write();
  expect(writes.map((write) => write.path)).toEqual(["/api/location", "/api/camera/image"]);
  await act(async () => {
    writes[0]!.finish(Response.json({ ok: true, location: fix }));
    writes[1]!.finish(Response.json({ ok: true, camera }));
  });
  expect(hub.client.location).toEqual(fix);
  expect(hub.client.locationPending).toBe(false);
  expect(hub.client.cameraPending.size).toBe(0);
  await hub.render(true);
  await write();
  expect(writes).toHaveLength(2);
});

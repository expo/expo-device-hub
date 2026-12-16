import { afterEach, expect, test } from "bun:test";
import { useLayoutEffect } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import { DeviceClientProvider } from "../DeviceClientProvider";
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

test.each(["ios", "android"] as const)(
  "%s: screenOnly keeps video and input alive while inspector subscriptions change",
  async (platform) => {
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

    const sources: Source[] = [];
    class Source extends EventTarget {
      closed = false;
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
    // Count every request before discovery can trigger a size change or a WebRTC offer.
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

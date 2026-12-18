import { afterEach, describe, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import {
  androidModeAvailability,
  parseServeEmuViewerTransports,
  useAndroidDeviceClient,
} from "../useAndroidDevice";
import { createGlobalStubs } from "./test-globals";

const WEBRTC_STREAM = {
  transport: "webrtc",
  codec: "h264",
  iceServers: [],
  iceTransportPolicy: "all",
};

describe("serve-emu viewer transports", () => {
  test("follow the advertised list and keep the old rule when it is missing", () => {
    const webrtc = {
      transport: "webrtc" as const,
      codec: "h264" as const,
      iceServers: [],
      iceTransportPolicy: "all" as const,
    };
    // `--transport webrtc` refuses a video WebSocket.
    expect(
      androidModeAvailability(webrtc, parseServeEmuViewerTransports({ available: ["webrtc"] })),
    ).toEqual({ mjpeg: false, h264: false, webrtc: true });
    // Without H.264 there is no WebRTC, so the WebSocket keeps video.
    expect(
      androidModeAvailability(webrtc, parseServeEmuViewerTransports({ available: ["websocket"] })),
    ).toEqual({ mjpeg: false, h264: true, webrtc: false });
    // The client takes ICE settings only from a WebRTC host, as before.
    expect(
      androidModeAvailability(
        { transport: "websocket" },
        parseServeEmuViewerTransports({ available: ["websocket", "webrtc"] }),
      ),
    ).toEqual({ mjpeg: false, h264: true, webrtc: false });
    // An older serve-emu without the list.
    expect(androidModeAvailability(webrtc, parseServeEmuViewerTransports(undefined))).toEqual({
      mjpeg: false,
      h264: true,
      webrtc: true,
    });
    expect(parseServeEmuViewerTransports({ available: ["carrier-pigeon"] })).toBeNull();
    expect(parseServeEmuViewerTransports({ available: "webrtc" })).toBeNull();
  });
});

const { stubGlobal, restoreGlobals } = createGlobalStubs();
let renderer: ReactTestRenderer | undefined;
afterEach(async () => {
  if (renderer) await act(async () => renderer?.unmount());
  renderer = undefined;
  restoreGlobals();
});

function stubBrowser(
  api: object,
  apiStatus = 200,
  apiResponse?: (attempt: number, signal: AbortSignal | undefined) => Response | undefined,
) {
  let apiAttempts = 0;
  const sockets: string[] = [];
  const requests: string[] = [];
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stubGlobal("window", {
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
  });
  stubGlobal("document", { hidden: false, addEventListener() {}, removeEventListener() {} });
  stubGlobal("VideoDecoder", class {});
  stubGlobal("EncodedVideoChunk", class {});
  stubGlobal("RTCRtpReceiver", { getCapabilities: () => null });
  stubGlobal(
    "RTCPeerConnection",
    class {
      iceGatheringState = "complete";
      connectionState = "new";
      localDescription = { type: "offer", sdp: "offer" };
      addTransceiver() {
        return {};
      }
      async createOffer() {
        return this.localDescription;
      }
      async setLocalDescription() {}
      async setRemoteDescription() {}
      close() {}
    },
  );
  stubGlobal(
    "WebSocket",
    class {
      static OPEN = 1;
      readyState = 0;
      constructor(url: string) {
        sockets.push(url);
      }
      send() {}
      close() {}
    },
  );
  stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    requests.push(String(url));
    const path = new URL(url).pathname;
    if (path === "/api") {
      const response = apiResponse?.(++apiAttempts, init?.signal ?? undefined);
      return response ?? Response.json(api, { status: apiStatus });
    }
    if (path === "/webrtc/offer") return Response.json({ type: "answer", sdp: "answer" });
    return Response.json({}, { status: 404 });
  });
  return { sockets, requests };
}

// The client from the latest render, for a test that waits across re-renders.
let latestClient: ReturnType<typeof useAndroidDeviceClient> | undefined;

async function renderAndroid() {
  let client!: ReturnType<typeof useAndroidDeviceClient>;
  function Harness() {
    latestClient = client = useAndroidDeviceClient({
      baseUrl: "https://hub.test",
      device: "emulator-5554",
      streamMode: "h264",
    });
    return null;
  }
  await act(async () => {
    renderer = create(<Harness />);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  return client;
}

test("an H.264 viewer of a WebRTC-only host uses WebRTC and never opens a video WebSocket", async () => {
  const { sockets, requests } = stubBrowser({
    stream: WEBRTC_STREAM,
    viewerTransports: { default: "webrtc", available: ["webrtc"], webrtc: WEBRTC_STREAM },
  });
  const client = await renderAndroid();
  expect(client.streamCapabilities?.modeAvailability).toEqual({
    mjpeg: false,
    h264: false,
    webrtc: true,
  });
  expect(sockets.length).toBeGreaterThan(0);
  expect(sockets.every((url) => new URL(url).searchParams.get("video") === "0")).toBe(true);
  expect(requests.some((url) => url.endsWith("/webrtc/offer?device=emulator-5554"))).toBe(true);
  expect(client.videoKind).toBe("video");
});

test("a WebSocket video transport ignores the trickle ICE flag", async () => {
  const { sockets, requests } = stubBrowser({
    webRtcTrickleIce: true,
    stream: { transport: "websocket" },
    viewerTransports: { default: "websocket", available: ["websocket"] },
  });
  const client = await renderAndroid();
  expect(client.videoKind).toBe("canvas");
  expect(sockets.map((url) => new URL(url).searchParams.get("frame-meta"))).toEqual(["1"]);
  expect(requests.filter((url) => url.includes("/webrtc/"))).toEqual([]);
});

test("an H.264 viewer of an older WebRTC host keeps the video WebSocket", async () => {
  const { sockets, requests } = stubBrowser({ stream: WEBRTC_STREAM });
  const client = await renderAndroid();
  expect(client.streamCapabilities?.modeAvailability).toEqual({
    mjpeg: false,
    h264: true,
    webrtc: true,
  });
  expect(sockets.map((url) => new URL(url).searchParams.get("frame-meta"))).toEqual(["1"]);
  expect(requests.some((url) => url.includes("/webrtc/offer"))).toBe(false);
  expect(client.videoKind).toBe("canvas");
});

test("an H.264 viewer still gets WebSocket video when /api fails", async () => {
  const { sockets, requests } = stubBrowser({ error: "unavailable" }, 503);
  const client = await renderAndroid();
  expect(requests.some((url) => new URL(url).pathname === "/api")).toBe(true);
  expect(sockets.map((url) => new URL(url).searchParams.get("frame-meta"))).toEqual(["1"]);
  expect(sockets.every((url) => new URL(url).searchParams.get("video") !== "0")).toBe(true);
  expect(requests.some((url) => url.includes("/webrtc/offer"))).toBe(false);
  expect(client.videoKind).toBe("canvas");
});

test("a stalled /api read is aborted, so a later poll discovers a WebRTC-only host", async () => {
  // The first `/api` answers its headers, then its body never arrives. Like a real fetch, the body
  // fails only when the request's signal aborts.
  const { requests } = stubBrowser(
    {
      stream: WEBRTC_STREAM,
      viewerTransports: { default: "webrtc", available: ["webrtc"], webrtc: WEBRTC_STREAM },
    },
    200,
    (attempt, signal) =>
      attempt === 1
        ? new Response(
            new ReadableStream({
              start(controller) {
                signal?.addEventListener("abort", () => controller.error(signal.reason));
              },
            }),
            { headers: { "Content-Type": "application/json" } },
          )
        : undefined,
  );
  await renderAndroid();
  // The read deadline (3 s) passes, then the next 1.5 s poll runs.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5000));
  });
  expect(requests.filter((url) => new URL(url).pathname === "/api").length).toBeGreaterThan(1);
  expect(latestClient?.streamCapabilities?.modeAvailability).toEqual({
    mjpeg: false,
    h264: false,
    webrtc: true,
  });
  expect(requests.some((url) => url.endsWith("/webrtc/offer?device=emulator-5554"))).toBe(true);
  expect(latestClient?.videoKind).toBe("video");
}, 10_000);

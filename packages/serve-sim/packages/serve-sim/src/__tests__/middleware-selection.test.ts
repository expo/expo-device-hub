import { describe, expect, test } from "bun:test";
import {
  deviceNameFromBootedNames,
  matchInstalledAppByDisplayName,
  previewConfigForState,
  rewriteStateForRequestHost,
  selectServeSimState,
  sseStreamPaths,
  type ServeSimState,
} from "../middleware";
import { parseForegroundAppLogMessage } from "../foreground-tracker";
import { inProcessServeSimState } from "../state";

const states: ServeSimState[] = [
  {
    pid: 101,
    port: 3100,
    device: "DEVICE-A",
    url: "http://127.0.0.1:3100",
    streamUrl: "http://127.0.0.1:3100/stream.mjpeg",
    wsUrl: "ws://127.0.0.1:3100/ws",
  },
  {
    pid: 102,
    port: 3101,
    device: "DEVICE-B",
    url: "http://127.0.0.1:3101",
    streamUrl: "http://127.0.0.1:3101/stream.mjpeg",
    wsUrl: "ws://127.0.0.1:3101/ws",
  },
];

describe("selectServeSimState", () => {
  test("matches Simulator UUIDs regardless of helper-state casing", () => {
    const lower = { ...states[0]!, device: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" };
    expect(selectServeSimState([lower], lower.device.toUpperCase())).toBe(lower);
  });

  test("keeps existing first-state behavior when no device is requested", () => {
    expect(selectServeSimState(states)?.device).toBe("DEVICE-A");
  });

  test("selects the requested device state", () => {
    expect(selectServeSimState(states, "DEVICE-B")?.device).toBe("DEVICE-B");
  });

  test("returns null when the requested device is not running", () => {
    expect(selectServeSimState(states, "DEVICE-C")).toBeNull();
  });
});

describe("previewConfigForState", () => {
  test("identifies hosted EAS workers without treating local builds as hosted", () => {
    const previousRunner = process.env.EAS_BUILD_RUNNER;
    try {
      delete process.env.EAS_BUILD_RUNNER;
      expect(previewConfigForState(states[0]!, "/preview", "token-xyz").isRunningOnEAS).toBe(false);
      process.env.EAS_BUILD_RUNNER = "local-build-plugin";
      expect(previewConfigForState(states[0]!, "/preview", "token-xyz").isRunningOnEAS).toBe(false);
      process.env.EAS_BUILD_RUNNER = "eas-build";
      expect(previewConfigForState(states[0]!, "/preview", "token-xyz").isRunningOnEAS).toBe(true);
    } finally {
      if (previousRunner === undefined) delete process.env.EAS_BUILD_RUNNER;
      else process.env.EAS_BUILD_RUNNER = previousRunner;
    }
  });

  test("advertises input admission only for helpers that support it", () => {
    expect(
      previewConfigForState(states[0]!, "/preview", "token-xyz").inputAdmission,
    ).toBeUndefined();
    const currentHelper = inProcessServeSimState("DEVICE-C", 3102);
    expect(previewConfigForState(currentHelper, "/preview", "token-xyz").inputAdmission).toBe(true);
  });
  test("advertises input paste only for helpers that support it", () => {
    expect(previewConfigForState(states[0]!, "/preview", "token-xyz").inputPaste).toBeUndefined();
    const currentHelper = inProcessServeSimState("DEVICE-C", 3102);
    expect(previewConfigForState(currentHelper, "/preview", "token-xyz").inputPaste).toBe(true);
  });
  test("advertises input copy only for helpers that support it", () => {
    expect(previewConfigForState(states[0]!, "/preview", "token-xyz").inputCopy).toBeUndefined();
    const currentHelper = inProcessServeSimState("DEVICE-C", 3102);
    expect(previewConfigForState(currentHelper, "/preview", "token-xyz").inputCopy).toBe(true);
  });
  test("returns the full client config shape with device-scoped endpoints", () => {
    const state = states[1]!;
    expect(previewConfigForState(state, "/preview", "token-xyz")).toEqual({
      ...state,
      basePath: "/preview",
      isRunningOnEAS: process.env.EAS_BUILD_RUNNER === "eas-build",
      logsEndpoint: "/preview/logs?device=DEVICE-B",
      crashesEndpoint: "/preview/crashes?device=DEVICE-B",
      appStateEndpoint: "/preview/appstate?device=DEVICE-B",
      appIconEndpoint: "/preview/api/apps/icon?device=DEVICE-B",
      eventLogEndpoint: "/preview/api/event-log?device=DEVICE-B",
      eventLogEventsEndpoint: "/preview/api/event-log/events?device=DEVICE-B",
      metricsEndpoint: "/preview/metrics?device=DEVICE-B",
      captureEndpoint: "/preview/network-capture?device=DEVICE-B",
      axEndpoint: "/preview/ax?device=DEVICE-B",
      cameraStatusEndpoint: "/preview/helper/DEVICE-B/camera/status",
      micStatusEndpoint: "/preview/helper/DEVICE-B/mic/status",
      devtoolsEndpoint: "/preview/devtools?device=DEVICE-B",
      streamSettingsEndpoint: "http://127.0.0.1:3101/stream-settings",
      chrome: null,
      gridApiEndpoint: "/preview/grid/api",
      gridCatalogEndpoint: "/preview/grid/api/catalog",
      gridStatusEndpoint: "/preview/grid/api/status",
      gridStatusEventsEndpoint: "/preview/grid/api/status/events",
      gridStartEndpoint: "/preview/grid/api/start",
      gridShutdownEndpoint: "/preview/grid/api/shutdown",
      gridMemoryEndpoint: "/preview/grid/api/memory",
      previewEndpoint: "/preview",
      execToken: "token-xyz",
    });
  });

  test("sets requireToken only when the preview is gated", () => {
    expect(
      previewConfigForState(states[0]!, "/preview", "token-xyz", undefined, false, true)
        .requireToken,
    ).toBe(true);
    expect("requireToken" in previewConfigForState(states[0]!, "/preview", "token-xyz")).toBe(
      false,
    );
  });

  test("sets shareUrl only when one was passed", () => {
    expect(
      previewConfigForState(
        states[0]!,
        "/preview",
        "token-xyz",
        undefined,
        false,
        false,
        "https://expo.dev/simulator-preview/abc",
      ).shareUrl,
    ).toBe("https://expo.dev/simulator-preview/abc");
    expect("shareUrl" in previewConfigForState(states[0]!, "/preview", "token-xyz")).toBe(false);
  });

  test("keeps sharing disabled in device configs, including a supplied public share URL", () => {
    expect(
      previewConfigForState(
        states[0]!,
        "/preview",
        "token-xyz",
        undefined,
        false,
        true,
        "https://expo.dev/simulator-preview/abc",
        true,
      ).disableShare,
    ).toBe(true);
    expect("disableShare" in previewConfigForState(states[0]!, "/preview", "token-xyz")).toBe(
      false,
    );
  });

  test("omits stream settings when none are pinned", () => {
    expect("streamSettings" in previewConfigForState(states[0]!, "/preview", "token-xyz")).toBe(
      false,
    );
  });

  test("targets settings at the process that owns the rewritten stream", () => {
    const state = rewriteStateForRequestHost(
      states[0]!,
      "preview.example.test",
      "/preview",
      "https",
      true,
    );
    expect(previewConfigForState(state, "/preview", "token-xyz").streamSettingsEndpoint).toBe(
      "https://preview.example.test/preview/helper/DEVICE-A/stream-settings",
    );
  });

  test("pins the stream codec in the client config", () => {
    expect(
      previewConfigForState(states[0]!, "/preview", "token-xyz", {
        transport: "http",
        codec: "mjpeg",
      }).streamSettings,
    ).toEqual({ transport: "http", codec: "mjpeg" });
  });

  test("keeps the legacy codec argument compatible with stream settings", () => {
    const config = previewConfigForState(states[0]!, "/preview", "token-xyz", "mjpeg");
    expect(config.codec).toBe("mjpeg");
    expect(config.streamSettings).toEqual({ transport: "http", codec: "mjpeg" });
  });

  test("passes WebRTC VP9 preference through to the client config", () => {
    expect(
      previewConfigForState(states[0]!, "/preview", "token-xyz", {
        transport: "webrtc",
        codec: "vp9",
      }).streamSettings,
    ).toEqual({ transport: "webrtc", codec: "vp9" });
  });

  test("builds the camera status endpoint correctly at the root mount", () => {
    expect(previewConfigForState(states[0]!, "", "token-xyz").cameraStatusEndpoint).toBe(
      "/helper/DEVICE-A/camera/status",
    );
  });

  test("builds the mic status endpoint at the root mount and escapes the device", () => {
    expect(previewConfigForState(states[0]!, "", "token-xyz").micStatusEndpoint).toBe(
      "/helper/DEVICE-A/mic/status",
    );
    expect(previewConfigForState(states[0]!, "/", "token-xyz").micStatusEndpoint).toBe(
      "/helper/DEVICE-A/mic/status",
    );
    expect(
      previewConfigForState({ ...states[0]!, device: "a/b c" }, "/preview", "token-xyz")
        .micStatusEndpoint,
    ).toBe("/preview/helper/a%2Fb%20c/mic/status");
  });
});

describe("rewriteStateForRequestHost", () => {
  const state = states[0]!;
  // Proxy mode routes browsers through the preview's same-origin `/helper`
  // proxy; the trailing args are (base, protocol, proxy).
  const proxy = (host: string | undefined, base = "", protocol: "http" | "https" = "http") =>
    rewriteStateForRequestHost(state, host, base, protocol, true);

  test("returns the state unchanged when host header is missing", () => {
    expect(rewriteStateForRequestHost(state, undefined)).toBe(state);
    expect(proxy(undefined)).toBe(state);
  });

  describe("default (direct helper URLs, no proxy)", () => {
    test("leaves loopback viewers on the helper's own port", () => {
      expect(rewriteStateForRequestHost(state, "localhost:3200")).toBe(state);
      expect(rewriteStateForRequestHost(state, "127.0.0.1:3200")).toBe(state);
      expect(rewriteStateForRequestHost(state, "[::1]:3200")).toBe(state);
    });

    test("swaps the loopback host for LAN/tunnel viewers, keeping the helper port", () => {
      expect(rewriteStateForRequestHost(state, "192.168.1.42:3200")).toEqual({
        ...state,
        url: "http://192.168.1.42:3100",
        streamUrl: "http://192.168.1.42:3100/stream.mjpeg",
        wsUrl: "ws://192.168.1.42:3100/ws",
      });
      expect(rewriteStateForRequestHost(state, "tunnel.example.com")).toEqual({
        ...state,
        url: "http://tunnel.example.com:3100",
        streamUrl: "http://tunnel.example.com:3100/stream.mjpeg",
        wsUrl: "ws://tunnel.example.com:3100/ws",
      });
    });
  });

  describe("proxy mode (same-origin /helper)", () => {
    test("rewrites loopback viewers through the same-origin helper proxy", () => {
      expect(proxy("localhost:3200")).toEqual({
        ...state,
        url: "http://localhost:3200/helper/DEVICE-A",
        streamUrl: "http://localhost:3200/helper/DEVICE-A/stream.mjpeg",
        wsUrl: "ws://localhost:3200/helper/DEVICE-A/ws",
      });
      expect(proxy("[::1]:3200")).toEqual({
        ...state,
        url: "http://[::1]:3200/helper/DEVICE-A",
        streamUrl: "http://[::1]:3200/helper/DEVICE-A/stream.mjpeg",
        wsUrl: "ws://[::1]:3200/helper/DEVICE-A/ws",
      });
    });

    test("rewrites LAN/tunnel viewers through the same-origin helper proxy", () => {
      expect(proxy("192.168.1.42:3200")).toEqual({
        ...state,
        url: "http://192.168.1.42:3200/helper/DEVICE-A",
        streamUrl: "http://192.168.1.42:3200/helper/DEVICE-A/stream.mjpeg",
        wsUrl: "ws://192.168.1.42:3200/helper/DEVICE-A/ws",
      });
      expect(proxy("tunnel.example.com")).toEqual({
        ...state,
        url: "http://tunnel.example.com/helper/DEVICE-A",
        streamUrl: "http://tunnel.example.com/helper/DEVICE-A/stream.mjpeg",
        wsUrl: "ws://tunnel.example.com/helper/DEVICE-A/ws",
      });
    });

    test("preserves middleware mount paths in helper proxy URLs", () => {
      expect(proxy("localhost:8081", "/preview")).toEqual({
        ...state,
        url: "http://localhost:8081/preview/helper/DEVICE-A",
        streamUrl: "http://localhost:8081/preview/helper/DEVICE-A/stream.mjpeg",
        wsUrl: "ws://localhost:8081/preview/helper/DEVICE-A/ws",
      });
    });

    test("uses https/wss when the request was forwarded as https", () => {
      expect(proxy("tunnel.example.com", "", "https")).toEqual({
        ...state,
        url: "https://tunnel.example.com/helper/DEVICE-A",
        streamUrl: "https://tunnel.example.com/helper/DEVICE-A/stream.mjpeg",
        wsUrl: "wss://tunnel.example.com/helper/DEVICE-A/ws",
      });
    });
  });
});

describe("parseForegroundAppLogMessage", () => {
  test("extracts bundle id and pid from SpringBoard foreground logs", () => {
    expect(
      parseForegroundAppLogMessage(
        "[app<com.example.SampleApp>:43117] Setting process visibility to: Foreground",
      ),
    ).toEqual({ bundleId: "com.example.SampleApp", pid: 43117 });
  });

  test("ignores unrelated log messages", () => {
    expect(parseForegroundAppLogMessage("Setting process visibility to: Background")).toBeNull();
  });
});

describe("matchInstalledAppByDisplayName", () => {
  test("matches the AX application label to an installed app bundle id", () => {
    expect(
      matchInstalledAppByDisplayName(
        {
          "com.example.SampleApp": {
            CFBundleDisplayName: "Sample App",
            CFBundleIdentifier: "com.example.SampleApp",
          },
          "com.apple.mobilesafari": {
            CFBundleDisplayName: "Safari",
            CFBundleIdentifier: "com.apple.mobilesafari",
          },
        },
        "Sample App",
      ),
    ).toBe("com.example.SampleApp");
  });

  test("falls back to bundle name fields and normalizes whitespace", () => {
    expect(
      matchInstalledAppByDisplayName(
        {
          "com.example.App": {
            CFBundleName: "Example App",
          },
        },
        " example   app ",
      ),
    ).toBe("com.example.App");
  });
});

describe("deviceNameFromBootedNames", () => {
  const udid = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
  const names = new Map([[udid, "iPhone 15"]]);

  test("finds the name for a lowercase udid against uppercase map keys", () => {
    expect(deviceNameFromBootedNames(names, udid.toLowerCase())).toBe("iPhone 15");
  });

  test("returns undefined when the udid is unknown", () => {
    expect(
      deviceNameFromBootedNames(names, "00000000-0000-0000-0000-000000000000"),
    ).toBeUndefined();
  });
});

describe("previewConfigForState session token", () => {
  // readServeSimStates reads every serve-sim state file on the host, and the page config is chosen
  // by a caller-supplied ?device=, so spreading the state would hand one instance's session token
  // to a visitor of another.
  test("never echoes the state file's session token", () => {
    const state: ServeSimState = {
      device: "DEVICE-A",
      pid: 1,
      port: 3200,
      url: "http://127.0.0.1:3200",
      wsUrl: "ws://127.0.0.1:3200/ws",
      streamUrl: "http://127.0.0.1:3200/stream",
      token: "OTHER_INSTANCE_SECRET",
    };

    const config = previewConfigForState(state, "", "MY_OWN_TOKEN");

    expect(JSON.stringify(config)).not.toContain("OTHER_INSTANCE_SECRET");
  });

  // The state file also holds short-lived TURN credentials, so only this server's own stream
  // settings may reach the page.
  test("never echoes another instance's TURN credentials", () => {
    const state: ServeSimState = {
      device: "DEVICE-A",
      pid: 1,
      port: 3200,
      url: "http://127.0.0.1:3200",
      wsUrl: "ws://127.0.0.1:3200/ws",
      streamUrl: "http://127.0.0.1:3200/stream",
      streamSettings: {
        transport: "webrtc",
        codec: "vp8",
        iceServers: [
          {
            urls: ["turns:turn.example.test:443"],
            username: "TURN_USER",
            credential: "TURN_SECRET",
          },
        ],
      },
    };

    const config = previewConfigForState(state, "", "MY_OWN_TOKEN");

    expect(JSON.stringify(config)).not.toContain("TURN_SECRET");
  });
});

describe("sseStreamPaths", () => {
  /**
   * The exec WebSocket refuses to proxy any SSE route not on its allowlist, and refuses it by ending the
   * subscription — which the client can only report as a dropped stream. `/network-capture` was missing
   * for exactly that reason: the route worked over plain HTTP and failed only in the browser, showing
   * "the capture stream disconnected" with no way to tell why. This holds the allowlist against the
   * endpoints the preview config actually advertises, so the next route can't be forgotten the same way.
   */
  const streamEndpointKeys = [
    "logsEndpoint",
    "appStateEndpoint",
    "eventLogEventsEndpoint",
    "metricsEndpoint",
    "captureEndpoint",
    "axEndpoint",
  ] as const;

  test("covers every streaming endpoint the preview config hands the client", () => {
    const config = previewConfigForState(states[0]!, "", "token");
    const allowed = new Set(sseStreamPaths(""));
    for (const key of streamEndpointKeys) {
      const advertised = String(config[key]).split("?")[0]!;
      expect(allowed.has(advertised)).toBe(true);
    }
  });

  test("includes the capture stream specifically", () => {
    expect(sseStreamPaths("")).toContain("/network-capture");
    // And honours a mount prefix, since the Hub serves it under one.
    expect(sseStreamPaths("/vendor/serve-sim")).toContain("/vendor/serve-sim/network-capture");
  });
});

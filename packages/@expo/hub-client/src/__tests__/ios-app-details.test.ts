import { describe, expect, test } from "bun:test";

import {
  applyIosAppState,
  type ExecResult,
  fetchIosAppDetails,
  fetchIosAppIcon,
  getIosAppDetails,
  mergeIosAppDetails,
} from "../ios-app-details";
import { type HostActionParams } from "../exec-ws";

const APP_PATH = "/Users/dev/Library/Developer/CoreSimulator/Devices/UDID/Foo.app";

const INFO_PLIST = {
  CFBundleDisplayName: "Foo",
  CFBundleName: "FooInternal",
  CFBundleShortVersionString: "1.2.3",
  CFBundleVersion: "456",
  MinimumOSVersion: "15.1",
  CFBundleExecutable: "Foo",
  CFBundleIcons: { CFBundlePrimaryIcon: { CFBundleIconFiles: ["AppIcon20x20", "AppIcon60x60"] } },
};

const ok = (stdout: string): ExecResult => ({ stdout, stderr: "", exitCode: 0 });
const fail = (stderr = "nope"): ExecResult => ({ stdout: "", stderr, exitCode: 1 });

type Call = { action: string; params?: HostActionParams };

/** Fake host-action runner that routes by action name and records every call. */
function fakeRun(handlers: {
  container?: ExecResult;
  plist?: ExecResult;
  iconPath?: ExecResult;
  base64?: ExecResult;
}) {
  const calls: Call[] = [];
  const run = async (action: string, params?: HostActionParams): Promise<ExecResult> => {
    calls.push({ action, params });
    switch (action) {
      case "app.container":
        return handlers.container ?? fail();
      case "app.infoPlist":
        return handlers.plist ?? fail();
      case "app.iconPath":
        return handlers.iconPath ?? fail("no icon found");
      case "file.readBase64":
        return handlers.base64 ?? fail();
      default:
        throw new Error(`unexpected action: ${action}`);
    }
  };
  return { run, calls };
}

describe("fetchIosAppDetails", () => {
  test("maps Info.plist fields and encodes the icon as a data URL", async () => {
    const { run, calls } = fakeRun({
      container: ok(`${APP_PATH}\n`),
      plist: ok(JSON.stringify(INFO_PLIST)),
      iconPath: ok(`${APP_PATH}/AppIcon60x60@2x.png\n`),
      base64: ok("aWNvbg==\n"),
    });

    const details = await fetchIosAppDetails(run, "UDID", "com.example.foo");
    expect(details).toEqual({
      appPath: APP_PATH,
      label: "Foo",
      version: "1.2.3",
      build: "456",
      minOS: "15.1",
      executable: "Foo",
      iconDataUrl: "data:image/png;base64,aWNvbg==",
    });
    // Only serve-sim's typed host actions are used — never a shell command.
    expect(calls.map((call) => call.action)).toEqual([
      "app.container",
      "app.infoPlist",
      "app.iconPath",
      "file.readBase64",
    ]);
    expect(calls[0]!.params).toEqual({ udid: "UDID", bundleId: "com.example.foo" });
    expect(calls[1]!.params).toEqual({ path: `${APP_PATH}/Info.plist` });
    // The icon probe asks for the *largest* icon variant from the plist first.
    expect(calls[2]!.params).toEqual({
      appPath: APP_PATH,
      candidates: [
        "AppIcon60x60@3x.png",
        "AppIcon60x60@2x.png",
        "AppIcon60x60.png",
        "AppIcon60x6060x60@3x.png",
        "AppIcon60x6060x60@2x.png",
      ],
    });
    expect(calls[3]!.params).toEqual({ path: `${APP_PATH}/AppIcon60x60@2x.png` });
  });

  test("returns null when the app container cannot be resolved", async () => {
    const { run } = fakeRun({ container: fail("No such file") });
    expect(await fetchIosAppDetails(run, "UDID", "com.apple.springboard")).toBeNull();
  });

  test("omits the icon when no loose PNG exists (Assets.car only)", async () => {
    const { run, calls } = fakeRun({
      container: ok(APP_PATH),
      plist: ok(JSON.stringify(INFO_PLIST)),
      iconPath: fail("no icon found"),
    });

    const details = await fetchIosAppDetails(run, "UDID", "com.example.foo");
    expect(details?.label).toBe("Foo");
    expect(details?.iconDataUrl).toBeUndefined();
    expect(calls.some((call) => call.action === "file.readBase64")).toBe(false);
  });

  test("leaves the icon to the HTTP route when asked to", async () => {
    const { run, calls } = fakeRun({
      container: ok(APP_PATH),
      plist: ok(JSON.stringify(INFO_PLIST)),
      iconPath: ok(`${APP_PATH}/AppIcon60x60@2x.png`),
      base64: ok("aWNvbg=="),
    });

    const details = await fetchIosAppDetails(run, "UDID", "com.example.foo", {
      includeIcon: false,
    });
    expect(details?.label).toBe("Foo");
    // No key at all, so merging the details cannot clear an icon the route already set.
    expect(details && "iconDataUrl" in details).toBe(false);
    expect(calls.map((call) => call.action)).toEqual(["app.container", "app.infoPlist"]);
  });

  test("survives an unparseable Info.plist", async () => {
    const { run } = fakeRun({ container: ok(APP_PATH), plist: ok("not json") });
    const details = await fetchIosAppDetails(run, "UDID", "com.example.foo");
    expect(details).toEqual({
      appPath: APP_PATH,
      label: undefined,
      version: undefined,
      build: undefined,
      minOS: undefined,
      executable: undefined,
      iconDataUrl: undefined,
    });
  });
});

describe("getIosAppDetails", () => {
  test("one inspector can cancel its lookup without cancelling another's", async () => {
    let cancel!: () => void;
    const first = getIosAppDetails(
      () =>
        new Promise((_, reject) => {
          cancel = () => reject(new DOMException("Aborted", "AbortError"));
        }),
      "UDID-A",
      "com.example.shared",
    );
    const { run } = fakeRun({ container: ok(APP_PATH), plist: ok("{}") });
    const second = getIosAppDetails(run, "UDID-A", "com.example.shared");
    cancel();
    const results = await Promise.allSettled([first, second]);
    expect(results[0].status).toBe("rejected");
    expect(results[1]).toMatchObject({ status: "fulfilled", value: { appPath: APP_PATH } });
  });

  test("caches completed lookups per udid:bundleId and retries after rejection", async () => {
    let runCount = 0;
    const failing = async (): Promise<ExecResult> => {
      runCount++;
      throw new Error("socket down");
    };
    await expect(getIosAppDetails(failing, "UDID-A", "com.example.cache")).rejects.toThrow();
    await expect(getIosAppDetails(failing, "UDID-A", "com.example.cache")).rejects.toThrow();
    expect(runCount).toBe(2);

    const { run, calls } = fakeRun({
      container: ok(APP_PATH),
      plist: ok(JSON.stringify(INFO_PLIST)),
      iconPath: fail(""),
    });
    const first = await getIosAppDetails(run, "UDID-A", "com.example.cache");
    const callsAfterFirst = calls.length;
    const second = await getIosAppDetails(run, "UDID-A", "com.example.cache");
    expect(second).toBe(first);
    expect(calls.length).toBe(callsAfterFirst);
  });
});

describe("fetchIosAppIcon", () => {
  const ICON_URL = "https://sim.example.test/preview/api/apps/icon?device=UDID";
  const ICON = { mimeType: "image/png", data: "aWNvbg==" };

  /** Answers each request with the next response, or throws when it is an Error. */
  function fakeFetch(...responses: Array<Response | Error>) {
    const urls: string[] = [];
    const fetchImpl = async (url: string) => {
      urls.push(url);
      const next = responses.shift();
      if (!next) throw new Error("unexpected request");
      if (next instanceof Error) throw next;
      return next;
    };
    return { fetchImpl, urls };
  }

  test("asks the advertised route for the bundle and returns a data URL", async () => {
    const { fetchImpl, urls } = fakeFetch(
      Response.json({ ok: true, bundleId: "com.example.foo", icon: ICON }),
    );

    expect(await fetchIosAppIcon(ICON_URL, "com.example.foo", { fetchImpl })).toBe(
      "data:image/png;base64,aWNvbg==",
    );
    expect(urls).toEqual([
      "https://sim.example.test/preview/api/apps/icon?device=UDID&bundleId=com.example.foo",
    ]);
  });

  test("returns null when the app has no loose icon", async () => {
    const { fetchImpl } = fakeFetch(
      Response.json({ ok: true, bundleId: "com.example.foo", icon: null }),
    );
    expect(await fetchIosAppIcon(ICON_URL, "com.example.foo", { fetchImpl })).toBeNull();
  });

  test("asks again on each call, so a reinstalled build shows its new icon", async () => {
    const { fetchImpl, urls } = fakeFetch(
      Response.json({ ok: true, bundleId: "com.example.foo", icon: null }),
      Response.json({ ok: true, bundleId: "com.example.foo", icon: ICON }),
    );
    expect(await fetchIosAppIcon(ICON_URL, "com.example.foo", { fetchImpl })).toBeNull();
    expect(await fetchIosAppIcon(ICON_URL, "com.example.foo", { fetchImpl })).toBe(
      "data:image/png;base64,aWNvbg==",
    );
    expect(urls.length).toBe(2);
  });

  test("retries a 5xx and a network error until the route recovers", async () => {
    const { fetchImpl, urls } = fakeFetch(
      Response.json({ ok: false, error: "simctl failed" }, { status: 503 }),
      new TypeError("Failed to fetch"),
      Response.json({ ok: true, bundleId: "com.example.foo", icon: ICON }),
    );
    expect(
      await fetchIosAppIcon(ICON_URL, "com.example.foo", { fetchImpl, retryDelaysMs: [0, 0, 0] }),
    ).toBe("data:image/png;base64,aWNvbg==");
    expect(urls.length).toBe(3);
  });

  test("gives up after the last retry", async () => {
    const { fetchImpl, urls } = fakeFetch(
      Response.json({ ok: false }, { status: 503 }),
      Response.json({ ok: false }, { status: 503 }),
    );
    await expect(
      fetchIosAppIcon(ICON_URL, "com.example.foo", { fetchImpl, retryDelaysMs: [0] }),
    ).rejects.toThrow("503");
    expect(urls.length).toBe(2);
  });

  test("does not retry a 4xx", async () => {
    const { fetchImpl, urls } = fakeFetch(
      Response.json({ ok: false, error: "not installed" }, { status: 404 }),
    );
    await expect(
      fetchIosAppIcon(ICON_URL, "com.example.foo", { fetchImpl, retryDelaysMs: [0, 0, 0] }),
    ).rejects.toThrow("404");
    expect(urls.length).toBe(1);
  });

  test("leaves no abort listener behind after a retry", async () => {
    const { signal } = new AbortController();
    let listeners = 0;
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = ((...args: Parameters<typeof add>) => {
      listeners++;
      add(...args);
    }) as typeof add;
    signal.removeEventListener = ((...args: Parameters<typeof remove>) => {
      listeners--;
      remove(...args);
    }) as typeof remove;
    const { fetchImpl } = fakeFetch(
      Response.json({ ok: false }, { status: 503 }),
      Response.json({ ok: true, bundleId: "com.example.foo", icon: ICON }),
    );

    await fetchIosAppIcon(ICON_URL, "com.example.foo", { fetchImpl, signal, retryDelaysMs: [0] });
    expect(listeners).toBe(0);
  });

  test("stops retrying when aborted", async () => {
    const controller = new AbortController();
    const { fetchImpl, urls } = fakeFetch(Response.json({ ok: false }, { status: 503 }));
    const pending = fetchIosAppIcon(ICON_URL, "com.example.foo", {
      fetchImpl,
      signal: controller.signal,
      retryDelaysMs: [60_000],
    });
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(urls.length).toBe(1);
  });
});

describe("applyIosAppState", () => {
  test("takes the label from the event", () => {
    expect(
      applyIosAppState(null, {
        bundleId: "com.apple.mobilesafari",
        pid: 6582,
        isReactNative: false,
        label: "Safari",
      }),
    ).toEqual({ id: "com.apple.mobilesafari", pid: 6582, isReactNative: false, label: "Safari" });
  });

  test("reads an event from an older serve-sim, without a label, as no label", () => {
    expect(applyIosAppState(null, { bundleId: "com.apple.mobilesafari", pid: 1 })).toEqual({
      id: "com.apple.mobilesafari",
      pid: 1,
      isReactNative: undefined,
    });
    expect(
      applyIosAppState(null, { bundleId: "com.apple.mobilesafari", pid: 1, label: null }),
    ).not.toHaveProperty("label");
  });

  test("returns the same object for a repeat event", () => {
    const prev = { id: "com.apple.mobilesafari", pid: 1, isReactNative: false, label: "Safari" };

    expect(
      applyIosAppState(prev, {
        bundleId: "com.apple.mobilesafari",
        pid: 1,
        isReactNative: false,
        label: "Safari",
      }),
    ).toBe(prev);
    expect(
      applyIosAppState(prev, { bundleId: "com.apple.mobilesafari", pid: 1, isReactNative: false }),
    ).toBe(prev);
  });

  test("adds a label that a later event for the same app carries", () => {
    // serve-sim reports Expo Go at once, then sends its label in a second event.
    const prev = { id: "host.exp.Exponent", pid: 7, isReactNative: true };

    expect(
      applyIosAppState(prev, {
        bundleId: "host.exp.Exponent",
        pid: 7,
        isReactNative: true,
        label: "Expo Go",
      }),
    ).toEqual({ ...prev, label: "Expo Go" });
  });

  test("keeps the bundle details on a relaunch with a new pid", () => {
    const prev = { id: "com.example.foo", pid: 1, label: "Foo", version: "1.2.3" };

    expect(applyIosAppState(prev, { bundleId: "com.example.foo", pid: 2 })).toEqual({
      ...prev,
      pid: 2,
      isReactNative: undefined,
    });
  });

  test("drops the old app's details when another app comes to the foreground", () => {
    const prev = { id: "com.example.foo", pid: 1, label: "Foo", version: "1.2.3" };

    expect(applyIosAppState(prev, { bundleId: "com.apple.Preferences", pid: 9 })).toEqual({
      id: "com.apple.Preferences",
      pid: 9,
      isReactNative: undefined,
    });
  });

  test("ignores an event without a bundle id", () => {
    const prev = { id: "com.example.foo" };

    expect(applyIosAppState(prev, { pid: 3 })).toBe(prev);
  });
});

describe("mergeIosAppDetails", () => {
  test("keeps the event label when app.infoPlist refuses the runtime path", async () => {
    // What a cloud worker answers for Safari: simctl finds the bundle under the cryptex mount, and
    // app.infoPlist refuses that path, which runHostAction reports as exit code 1.
    const { run } = fakeRun({
      container: ok("/private/var/run/com.apple.security.cryptexd/mnt/X/MobileSafari.app\n"),
      plist: fail("app.infoPlist: path is outside the paths this preview may read"),
    });
    const details = await fetchIosAppDetails(run, "UDID", "com.apple.mobilesafari", {
      includeIcon: false,
    });
    const prev = { id: "com.apple.mobilesafari", pid: 6582, label: "Safari" };

    expect(details?.label).toBeUndefined();
    expect(mergeIosAppDetails(prev, details!)).toMatchObject({
      id: "com.apple.mobilesafari",
      label: "Safari",
    });
  });

  test("takes the other bundle fields when the read succeeds", () => {
    const prev = { id: "com.example.foo", pid: 1, label: "Foo" };

    expect(
      mergeIosAppDetails(prev, { appPath: APP_PATH, label: "Foo", version: "1.2.3", build: "456" }),
    ).toEqual({ ...prev, appPath: APP_PATH, version: "1.2.3", build: "456" });
  });
});

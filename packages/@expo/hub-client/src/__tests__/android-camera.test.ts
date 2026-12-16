import { describe, expect, test } from "bun:test";

import {
  androidCameraErrorMessage,
  androidCameraImagePath,
  applyCameraRead,
  keepPendingCameraFeeds,
  NO_ANDROID_CAMERA,
  parseAndroidCameraObject,
  parseAndroidCameraStatus,
  staleCameraFacings,
} from "../android-camera";
import { type DeviceCameraFacing } from "../types";

/** The live fields that a client derives for a still-image response from an older serve-emu. */
const LEGACY_LIVE = {
  liveSupported: false,
  emulatorRestartRequired: false,
  webcamId: null,
  streaming: false,
  inUse: null,
  activeCameras: [],
  physicalRotation: null,
} as const;

const stubImageUrl = (facing: DeviceCameraFacing, digest: string | null) =>
  `image:${facing}:${digest ?? "none"}`;

describe("Android camera status contract", () => {
  test("normalizes a full serve-emu payload", () => {
    const parsed = parseAndroidCameraStatus(
      {
        ok: true,
        camera: {
          serial: "emulator-5554",
          supported: true,
          wiredAtLaunch: true,
          feeds: [
            {
              facing: "back",
              path: "/tmp/back.png",
              present: true,
              placeholder: true,
              width: 640,
              height: 480,
              bytes: 1024,
              digest: "abc",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
            {
              facing: "front",
              path: "/tmp/front.png",
              present: false,
              placeholder: false,
              width: null,
              height: null,
              bytes: null,
              digest: null,
              updatedAt: null,
            },
          ],
        },
      },
      stubImageUrl,
    );

    expect(parsed).toEqual({
      supported: true,
      olderServer: true,
      status: {
        wiredAtLaunch: true,
        feeds: [
          {
            facing: "back",
            placeholder: true,
            width: 640,
            height: 480,
            bytes: 1024,
            imageUrl: "image:back:abc",
          },
          {
            facing: "front",
            placeholder: false,
            width: null,
            height: null,
            bytes: null,
            imageUrl: null,
          },
        ],
        mode: "imagefile",
        source: "placeholder",
        ...LEGACY_LIVE,
      },
    });
  });

  test("rejects malformed payloads", () => {
    const camera = { supported: true, wiredAtLaunch: false, feeds: [] };
    expect(parseAndroidCameraStatus({ camera }, stubImageUrl)).toBeNull();
    expect(parseAndroidCameraStatus({ ok: true }, stubImageUrl)).toBeNull();
    expect(
      parseAndroidCameraStatus({ ok: true, camera: { ...camera, feeds: {} } }, stubImageUrl),
    ).toBeNull();
    expect(
      parseAndroidCameraStatus(
        { ok: true, camera: { ...camera, wiredAtLaunch: "yes" } },
        stubImageUrl,
      ),
    ).toBeNull();
  });

  test("drops a feed with an unknown facing and keeps its siblings", () => {
    const parsed = parseAndroidCameraStatus(
      {
        ok: true,
        camera: {
          supported: true,
          wiredAtLaunch: false,
          feeds: [
            { facing: "external", present: true, placeholder: false, digest: "zzz" },
            { facing: "front", present: true, placeholder: false, digest: null },
          ],
        },
      },
      stubImageUrl,
    );

    expect(parsed?.status.feeds).toEqual([
      {
        facing: "front",
        placeholder: false,
        width: null,
        height: null,
        bytes: null,
        imageUrl: "image:front:none",
      },
    ]);
  });
});

describe("parseAndroidCameraObject", () => {
  test("reads every live field of a new serve-emu", () => {
    const read = parseAndroidCameraObject(
      {
        serial: "emulator-5554",
        supported: true,
        wiredAtLaunch: false,
        launchArgs: [],
        feeds: [],
        mode: "environment",
        liveSupported: true,
        emulatorRestartRequired: false,
        source: "webcam",
        webcamId: "host-cam-1",
        streaming: false,
        inUse: true,
        activeCameras: [
          { cameraId: "11", facing: "front" },
          { cameraId: 12, facing: "front" },
          { cameraId: "13", facing: "side" },
        ],
        physicalRotation: 2,
      },
      stubImageUrl,
    );
    expect(read?.olderServer).toBe(false);
    expect(read?.status).toMatchObject({
      mode: "environment",
      liveSupported: true,
      source: "webcam",
      webcamId: "host-cam-1",
      inUse: true,
      activeCameras: [{ cameraId: "11", facing: "front" }],
      physicalRotation: 2,
    });
  });

  test("an older serve-emu gets the contract's fallback values", () => {
    const base = { supported: true, wiredAtLaunch: true, launchArgs: [] };
    const custom = parseAndroidCameraObject(
      {
        ...base,
        feeds: [
          { facing: "back", present: true, placeholder: false, digest: "d" },
          { facing: "front", present: true, placeholder: true, digest: "p" },
        ],
      },
      stubImageUrl,
    );
    expect(custom?.olderServer).toBe(true);
    expect(custom?.status).toMatchObject({
      mode: "imagefile",
      liveSupported: false,
      emulatorRestartRequired: false,
      source: "image",
      webcamId: null,
      streaming: false,
      inUse: null,
      activeCameras: [],
      physicalRotation: null,
    });
    const placeholder = parseAndroidCameraObject(
      {
        ...base,
        wiredAtLaunch: false,
        feeds: [{ facing: "back", present: false, placeholder: false }],
      },
      stubImageUrl,
    );
    expect(placeholder?.olderServer).toBe(true);
    expect(placeholder?.status).toMatchObject({ mode: null, source: "placeholder" });
  });

  test("an explicit null mode and odd values stay safe", () => {
    const read = parseAndroidCameraObject(
      {
        supported: false,
        wiredAtLaunch: true,
        feeds: [],
        mode: null,
        source: "laser",
        webcamId: "stale",
        inUse: "yes",
        physicalRotation: 4,
      },
      stubImageUrl,
    );
    expect(read?.olderServer).toBe(false);
    expect(read?.status).toMatchObject({
      mode: null,
      source: "placeholder",
      webcamId: null,
      inUse: null,
      physicalRotation: null,
    });
  });

  test("treats undefined or inherited mode as an older server and rejects empty webcamId", () => {
    const withUndefinedMode = parseAndroidCameraObject(
      {
        supported: true,
        wiredAtLaunch: true,
        feeds: [],
        mode: undefined,
      },
      stubImageUrl,
    );
    expect(withUndefinedMode?.olderServer).toBe(true);
    expect(withUndefinedMode?.status.mode).toBe("imagefile");

    const withProtoMode = Object.assign(Object.create({ mode: "environment" }), {
      supported: true,
      wiredAtLaunch: true,
      feeds: [],
    });
    const parsedProto = parseAndroidCameraObject(withProtoMode, stubImageUrl);
    expect(parsedProto?.olderServer).toBe(true);
    expect(parsedProto?.status.mode).toBe("imagefile");

    const withEmptyWebcam = parseAndroidCameraObject(
      {
        supported: true,
        wiredAtLaunch: true,
        feeds: [],
        mode: "environment",
        source: "webcam",
        webcamId: "",
      },
      stubImageUrl,
    );
    expect(withEmptyWebcam?.olderServer).toBe(false);
    expect(withEmptyWebcam?.status.webcamId).toBeNull();
  });
});

describe("Android camera image path", () => {
  test("adds the digest so a replaced image refetches", () => {
    expect(androidCameraImagePath("back", "a b/c")).toBe(
      "/api/camera/image?facing=back&v=a%20b%2Fc",
    );
    expect(androidCameraImagePath("front", null)).toBe("/api/camera/image?facing=front");
  });
});

describe("Android camera error message", () => {
  test("prefers the backend message over the HTTP status", () => {
    expect(androidCameraErrorMessage(500, { error: "camera not wired at launch" })).toBe(
      "camera not wired at launch",
    );
    expect(androidCameraErrorMessage(400, { error: 12 })).toBe("Camera update failed (400)");
  });
});

describe("keepPendingCameraFeeds", () => {
  const feed = (facing: "back" | "front", bytes: number) => ({
    facing,
    placeholder: false,
    width: 4,
    height: 3,
    bytes,
    imageUrl: `/img/${facing}/${bytes}`,
  });
  const live = { mode: "imagefile", source: "image", ...LEGACY_LIVE } as const;
  const current = { wiredAtLaunch: true, feeds: [feed("back", 1), feed("front", 1)], ...live };
  const next = { wiredAtLaunch: true, feeds: [feed("back", 2), feed("front", 2)], ...live };

  test("keeps the held feed for a pending facing and takes the rest from the new read", () => {
    const merged = keepPendingCameraFeeds(current, next, new Set(["front"]));
    expect(merged.feeds).toEqual([feed("back", 2), feed("front", 1)]);
  });

  test("returns the new read untouched when nothing is pending or nothing is held", () => {
    expect(keepPendingCameraFeeds(current, next, new Set())).toBe(next);
    expect(keepPendingCameraFeeds(null, next, new Set(["back"]))).toBe(next);
  });
});

describe("staleCameraFacings", () => {
  const none: ReadonlySet<DeviceCameraFacing> = new Set();
  const steady = { back: 1, front: 1 };

  test("holds a facing whose write was pending as the read started", () => {
    expect([...staleCameraFacings(new Set(["front"]), none, steady, steady)]).toEqual(["front"]);
  });

  test("holds a facing whose write is pending now", () => {
    expect([...staleCameraFacings(none, new Set(["front"]), steady, steady)]).toEqual(["front"]);
  });

  test("holds a facing whose write began and ended inside the read", () => {
    expect([...staleCameraFacings(none, none, steady, { back: 1, front: 2 })]).toEqual(["front"]);
  });

  test("takes an untouched facing from the read", () => {
    const held = staleCameraFacings(new Set(["front"]), new Set(["front"]), steady, {
      back: 1,
      front: 3,
    });
    expect(held.has("back")).toBe(false);
    expect([...staleCameraFacings(none, none, steady, steady)]).toEqual([]);
  });
});

describe("applyCameraRead", () => {
  const feed = {
    facing: "back" as const,
    placeholder: false,
    width: 4,
    height: 3,
    bytes: 9,
    imageUrl: "/img/back",
  };
  const held = {
    status: {
      wiredAtLaunch: true,
      feeds: [feed],
      mode: "imagefile",
      source: "image",
      ...LEGACY_LIVE,
    } as const,
    supported: true,
    olderServer: false,
  };

  test("keeps the last good state when the read failed or could not be parsed", () => {
    expect(applyCameraRead(held, null, new Set())).toBe(held);
    expect(applyCameraRead(NO_ANDROID_CAMERA, null, new Set())).toBe(NO_ANDROID_CAMERA);
  });

  test("turns support off only from a payload that says so", () => {
    const read = {
      supported: false,
      olderServer: false,
      status: {
        wiredAtLaunch: false,
        feeds: [],
        mode: null,
        source: "placeholder",
        ...LEGACY_LIVE,
      },
    } as const;
    expect(applyCameraRead(held, read, new Set())).toEqual({
      status: read.status,
      supported: false,
      olderServer: false,
    });
  });

  test("holds the feed of a facing with a write in flight", () => {
    const replaced = { ...feed, bytes: 1, imageUrl: "/img/back/old" };
    const read = {
      supported: true,
      olderServer: false,
      status: { ...held.status, feeds: [replaced] },
    };
    expect(applyCameraRead(held, read, new Set(["back"])).status?.feeds).toEqual([feed]);
  });

  test("derives the image source from a held custom feed when a stale read says placeholder", () => {
    const testCard = { ...feed, placeholder: true, imageUrl: "/img/back/card" };
    const read = {
      supported: true,
      olderServer: false,
      status: { ...held.status, feeds: [testCard], source: "placeholder" },
    } as const;
    const status = applyCameraRead(held, read, new Set(["back"])).status;
    expect(status?.feeds).toEqual([feed]);
    expect(status?.source).toBe("image");
  });

  test("keeps the live source of an environment-mode read", () => {
    const read = {
      supported: true,
      olderServer: false,
      status: {
        ...held.status,
        mode: "environment",
        feeds: [{ ...feed, placeholder: true }],
        source: "browser",
        liveSupported: true,
      },
    } as const;
    expect(applyCameraRead(held, read, new Set(["back"])).status?.source).toBe("browser");
  });
});

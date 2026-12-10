import { afterEach, describe, expect, test } from "bun:test";
import { cameraFrameGrantToast } from "../client/components/app-toasts";
import { requestFramePermission } from "../client/utils/frame-permission";

const names = ["window", "document", "navigator"] as const;
const previous = new Map(
  names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
);

function setGlobal(name: (typeof names)[number], value: unknown) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

/** A framed page that asked the embedding page for the camera, now loaded again. */
function reloadAfterCameraRequest(options: {
  policy: boolean;
  browserState: PermissionState | "unsupported";
}) {
  const stored = new Map<string, string>();
  setGlobal("window", {
    parent: { postMessage() {} },
    sessionStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    },
  });
  setGlobal(
    "document",
    options.policy ? { permissionsPolicy: { allowsFeature: (f: string) => f === "camera" } } : {},
  );
  setGlobal("navigator", {
    permissions: {
      query: async ({ name }: { name: string }) => {
        if (options.browserState === "unsupported" || name !== "camera") throw new TypeError();
        return { state: options.browserState };
      },
    },
  });
  requestFramePermission("camera");
}

afterEach(() => {
  for (const [name, descriptor] of previous) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});

describe("cameraFrameGrantToast", () => {
  test("confirms a grant that the frame policy shows", async () => {
    reloadAfterCameraRequest({ policy: true, browserState: "prompt" });
    expect(await cameraFrameGrantToast()).toEqual({
      status: "success",
      message: "Camera allowed. Pick Browser camera again",
    });
    // The grant is reported once.
    expect(await cameraFrameGrantToast()).toBeNull();
  });

  test("does not claim a grant that the browser cannot confirm", async () => {
    reloadAfterCameraRequest({ policy: false, browserState: "unsupported" });
    const toast = await cameraFrameGrantToast();
    expect(toast).toEqual({ status: "info", message: "Pick Browser camera again" });
    expect(toast?.message).not.toContain("allowed");
  });

  test("shows nothing when the browser has recorded a camera denial", async () => {
    reloadAfterCameraRequest({ policy: true, browserState: "denied" });
    expect(await cameraFrameGrantToast()).toBeNull();
  });
});

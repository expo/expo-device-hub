import { afterEach, describe, expect, test } from "bun:test";
import { microphoneFrameGrantToast } from "../client/components/app-toasts";
import { requestFramePermission } from "../client/utils/frame-permission";

const names = ["window", "document", "navigator"] as const;
const previous = new Map(
  names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
);

function setGlobal(name: (typeof names)[number], value: unknown) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

/** A framed page that asked the embedding page for the microphone, now loaded again. */
function reloadAfterMicrophoneRequest(options: {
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
    options.policy
      ? { permissionsPolicy: { allowsFeature: (f: string) => f === "microphone" } }
      : {},
  );
  setGlobal("navigator", {
    permissions: {
      query: async ({ name }: { name: string }) => {
        if (options.browserState === "unsupported" || name !== "microphone") throw new TypeError();
        return { state: options.browserState };
      },
    },
  });
  requestFramePermission("microphone");
}

afterEach(() => {
  for (const [name, descriptor] of previous) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});

describe("microphoneFrameGrantToast", () => {
  test("confirms a grant that the frame policy shows", async () => {
    reloadAfterMicrophoneRequest({ policy: true, browserState: "prompt" });
    expect(await microphoneFrameGrantToast()).toEqual({
      status: "success",
      message: "Microphone allowed. Pick Browser microphone again",
    });
    // The grant is reported once.
    expect(await microphoneFrameGrantToast()).toBeNull();
  });

  test("does not claim a grant that the browser cannot confirm", async () => {
    reloadAfterMicrophoneRequest({ policy: false, browserState: "unsupported" });
    const toast = await microphoneFrameGrantToast();
    expect(toast).toEqual({ status: "info", message: "Pick Browser microphone again" });
    expect(toast?.message).not.toContain("allowed");
  });

  test("shows nothing when the browser has recorded a microphone denial", async () => {
    reloadAfterMicrophoneRequest({ policy: true, browserState: "denied" });
    expect(await microphoneFrameGrantToast()).toBeNull();
  });
});

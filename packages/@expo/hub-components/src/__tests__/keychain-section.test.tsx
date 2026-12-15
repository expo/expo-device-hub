import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";

import { type DeviceClient, type KeychainWriteResult } from "@expo/hub-client";
import { Button } from "../components/Button";
import { Select } from "../components/Select";
import { KEYCHAIN_FORMATS } from "../../../../serve-sim/packages/serve-sim/src/keychain";
import {
  describeKeychainWrite,
  displayKeychainIdentifier,
  KEYCHAIN_FORMAT_UI,
  parseKeychainDraft,
} from "../dashboard/keychainInput";
import { KeychainSection } from "../dashboard/KeychainSection";
import { createGlobalStubs } from "./test-globals";

const { stubGlobal, restoreGlobals } = createGlobalStubs();
const APP = "com.example.app";

let renderer: ReactTestRenderer | undefined;
afterEach(async () => {
  if (renderer) await act(async () => renderer?.unmount());
  renderer = undefined;
  restoreGlobals();
});

type Calls = Array<{ fn: string; appId: string; arg?: unknown; options?: unknown }>;

function keychainClient(overrides: Partial<DeviceClient> = {}, keys: string[] = []) {
  const calls: Calls = [];
  const applied = (names: string[]): KeychainWriteResult => ({
    applied: true,
    keys: names.map((key) => ({ key, status: 0, ok: true, message: "ok" })),
  });
  const client = {
    capabilities: { keychain: true },
    foregroundApp: { id: APP },
    listKeychainKeys: async (appId: string, options?: unknown) => {
      calls.push({ fn: "list", appId, options });
      return keys;
    },
    setKeychainValues: async (appId: string, values: Record<string, string>, options?: unknown) => {
      calls.push({ fn: "set", appId, arg: values, options });
      return applied(Object.keys(values));
    },
    deleteKeychainValues: async (appId: string, names: readonly string[], options?: unknown) => {
      calls.push({ fn: "delete", appId, arg: names, options });
      return applied([...names]);
    },
    ...overrides,
  } as unknown as DeviceClient;
  return { client, calls };
}

async function setup(client: DeviceClient) {
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stubGlobal("window", { setTimeout, clearTimeout });
  // Radix Select checks for an enclosing form, which react-test-renderer has no DOM for.
  stubGlobal("HTMLFormElement", class {});
  await act(async () => {
    renderer = create(<KeychainSection client={client} defaultOpen />);
  });
  const root = renderer!.root;
  const button = (label: string) =>
    root.findAllByType(Button).find((node: ReactTestInstance) => node.props.children === label);
  const text = () => JSON.stringify(renderer!.toJSON());
  return {
    button,
    text,
    field: (label: string) => root.findByProps({ "aria-label": label }),
    click: (label: string) => act(async () => button(label)!.props.onClick()),
    type: (label: string, value: string) =>
      act(async () =>
        root.findByProps({ "aria-label": label }).props.onChange({ currentTarget: { value } }),
      ),
    paste: async (label: string, value: string) => {
      let canceled = false;
      await act(async () =>
        root.findByProps({ "aria-label": label }).props.onPaste({
          clipboardData: { getData: () => value },
          preventDefault() {
            canceled = true;
          },
        }),
      );
      return canceled;
    },
    choose: (value: string) =>
      act(async () =>
        root
          .findAllByType(Select)
          .find((node: ReactTestInstance) => node.props.ariaLabel === "Keychain format")!
          .props.onChange(value),
      ),
    rerender: (next: DeviceClient) =>
      act(async () => renderer!.update(<KeychainSection client={next} defaultOpen />)),
  };
}

// hub-client copies serve-sim's format names, so this checks the copy against the source.
test("offers every format serve-sim stores, and no other", () => {
  expect(Object.keys(KEYCHAIN_FORMAT_UI).sort()).toEqual([...KEYCHAIN_FORMATS].sort());
});

test("asks for a foreground app before anything else, and treats the home screen as none", () => {
  for (const foregroundApp of [null, { id: "com.apple.springboard" }]) {
    const { client } = keychainClient({ foregroundApp });
    expect(renderToStaticMarkup(<KeychainSection client={client} defaultOpen />)).toContain(
      "No app is in the foreground.",
    );
  }
});

test("offers no controls for a system app, which serve-sim cannot reach", () => {
  const { client, calls } = keychainClient({ foregroundApp: { id: "com.apple.mobilesafari" } });
  const html = renderToStaticMarkup(<KeychainSection client={client} defaultOpen />);
  expect(html).toContain(
    "com.apple.mobilesafari is a system app. Keychain works in user apps only.",
  );
  expect(html).not.toContain("Keychain key");
  expect(calls).toEqual([]);
});

test("lists the app's keys with a Delete button each", async () => {
  const { client, calls } = keychainClient({}, ["accessToken", "refreshToken"]);
  const s = await setup(client);
  expect(calls).toEqual([{ fn: "list", appId: APP, options: { format: "expo-secure-store" } }]);
  expect(s.text()).toContain("accessToken");
  expect(s.text()).toContain("refreshToken");
  expect(s.text()).toContain("Keys for service app.");
  await s.type("Keychain service", "auth");
  expect(s.button("Delete")!.props.disabled).toBe(true);
  await s.click("List keys");
  expect(calls.at(-1)).toEqual({
    fn: "list",
    appId: APP,
    options: { format: "expo-secure-store", service: "auth" },
  });
  expect(s.text()).toContain("Keys for service auth.");
  expect(s.button("Delete")!.props.disabled).toBe(false);
  expect(s.button("Delete")!.props["aria-label"]).toBe("Delete accessToken");
  await s.click("Delete");
  expect(calls.find((call) => call.fn === "delete")).toEqual({
    fn: "delete",
    appId: APP,
    arg: ["accessToken"],
    options: { format: "expo-secure-store", service: "auth" },
  });
  expect(s.text()).toContain("Deleted accessToken in com.example.app.");
});

test("uses the exact KeychainSwift prefix for list, set, and delete", async () => {
  const { client, calls } = keychainClient({}, ["accessToken"]);
  const s = await setup(client);
  await s.choose("keychain-swift");
  expect(calls.at(-1)?.options).toEqual({ format: "keychain-swift" });
  await s.type("Keychain key prefix", " qa_ ");
  expect(s.button("Delete")!.props.disabled).toBe(true);
  await s.click("List keys");
  const options = { format: "keychain-swift", keyPrefix: " qa_ " };
  expect(calls.at(-1)).toEqual({ fn: "list", appId: APP, options });
  expect(s.button("Delete")!.props.disabled).toBe(false);
  await s.click("Delete");
  expect(calls.find((call) => call.fn === "delete")).toEqual({
    fn: "delete",
    appId: APP,
    arg: ["accessToken"],
    options,
  });
  await s.type("Keychain key", "accessToken");
  await s.type("Keychain value", "fixture");
  await s.click("Set");
  expect(calls.find((call) => call.fn === "set")).toEqual({
    fn: "set",
    appId: APP,
    arg: { accessToken: "fixture" },
    options: { ...options, relaunch: false },
  });
});

test("sets one key, clears the form, and reads the keys again", async () => {
  const { client, calls } = keychainClient();
  const s = await setup(client);
  await s.type("Keychain key", "accessToken");
  await s.type("Keychain value", "tok");
  await s.type("Keychain service", "auth");
  await s.click("Set");
  expect(calls.find((call) => call.fn === "set")).toEqual({
    fn: "set",
    appId: APP,
    arg: { accessToken: "tok" },
    options: { format: "expo-secure-store", service: "auth", relaunch: false },
  });
  expect(s.text()).toContain("Set accessToken in com.example.app.");
  // The keys are read again where the value went.
  expect(calls.filter((call) => call.fn === "list").at(-1)).toEqual({
    fn: "list",
    appId: APP,
    options: { format: "expo-secure-store", service: "auth" },
  });
  expect(s.text()).not.toContain('"tok"');
});

test("a new format clears the keys of the old one", async () => {
  let finish: (keys: string[]) => void = () => {};
  let calls = 0;
  const { client } = keychainClient({
    listKeychainKeys: () =>
      ++calls === 1
        ? Promise.resolve(["secure-key"])
        : new Promise((resolve) => (finish = resolve)),
  });
  const s = await setup(client);
  expect(s.text()).toContain("secure-key");
  await s.choose("generic-password");
  await s.type("Keychain service", "com.example.auth");
  await act(async () => s.field("Keychain service").props.onKeyDown({ key: "Enter" }));
  expect(s.text()).not.toContain("secure-key");
  expect(s.text()).toContain("Reading keys…");
  await act(async () => finish(["generic-key"]));
  expect(s.text()).toContain("generic-key");
});

test("generic-password preserves spaces in a single key", async () => {
  const { client, calls } = keychainClient();
  const s = await setup(client);
  await s.choose("generic-password");
  await s.type("Keychain service", "auth");
  await s.type("Keychain key", " token ");
  await s.type("Keychain value", "synthetic");
  await s.click("Set");
  expect(calls.find((call) => call.fn === "set")).toMatchObject({
    appId: APP,
    arg: { " token ": "synthetic" },
    options: { format: "generic-password", service: "auth", relaunch: false },
  });
});

test("generic-password preserves the exact service for list, set, and delete", async () => {
  const { client, calls } = keychainClient({}, ["token"]);
  const s = await setup(client);
  await s.choose("generic-password");
  await s.type("Keychain service", " auth ");
  await act(async () => s.field("Keychain service").props.onKeyDown({ key: "Enter" }));
  await s.type("Keychain key", "token");
  await s.type("Keychain value", "synthetic");
  await s.click("Set");
  await s.type("Keychain service", "other");
  expect(s.button("Delete")!.props.disabled).toBe(true);
  await s.click("Delete");
  expect(calls.some((call) => call.fn === "delete")).toBe(false);
  await s.type("Keychain service", " auth ");
  expect(s.button("Delete")!.props.disabled).toBe(false);
  await s.click("Delete");
  const options = { format: "generic-password", service: " auth " };
  expect(calls.filter((call) => call.fn === "list").at(-1)?.options).toEqual(options);
  expect(calls.find((call) => call.fn === "set")).toMatchObject({
    appId: APP,
    arg: { token: "synthetic" },
    options: { ...options, relaunch: false },
  });
  expect(calls.find((call) => call.fn === "delete")).toMatchObject({
    appId: APP,
    arg: ["token"],
    options,
  });
});

test("distinguishes keys and services whose whitespace changes the target", async () => {
  const { client, calls } = keychainClient({}, ["token", " token "]);
  const s = await setup(client);
  await s.choose("generic-password");
  await s.type("Keychain service", " auth ");
  await s.click("List keys");

  expect(s.text()).toContain(JSON.stringify('Keys for service "\\u0020auth\\u0020".'));
  expect(s.text()).toContain(JSON.stringify("Delete token"));
  expect(s.text()).toContain(JSON.stringify('Delete "\\u0020token\\u0020"'));
  expect(calls.at(-1)?.options).toEqual({ format: "generic-password", service: " auth " });
});

test("a dropped multiline service is canceled before changing the target", async () => {
  const { client } = keychainClient();
  const s = await setup(client);
  let canceled = false;
  await act(async () =>
    s.field("Keychain service").props.onDrop?.({
      dataTransfer: { getData: () => "auth\nother" },
      preventDefault() {
        canceled = true;
      },
    }),
  );
  expect(canceled).toBe(true);
  expect(s.button("Set")?.props.disabled).toBe(true);
});

test("displays invisible characters in keychain identifiers", () => {
  expect(displayKeychainIdentifier("token\u200b")).toBe('"token\\u200b"');
});

test("KeychainAccess displays and targets the app's bundle-ID service by default", async () => {
  const { client, calls } = keychainClient({}, ["token"]);
  const s = await setup(client);
  await s.choose("keychain-access");
  expect(s.text()).toContain(`Keys for service ${APP}.`);
  expect(s.text()).toContain("Lists and changes local Keychain items only.");
  expect(calls.at(-1)).toEqual({ fn: "list", appId: APP, options: { format: "keychain-access" } });
  await s.click("Delete");
  expect(calls.find((call) => call.fn === "delete")).toEqual({
    fn: "delete",
    appId: APP,
    arg: ["token"],
    options: { format: "keychain-access" },
  });

  await s.type("Keychain service", " auth ");
  expect(s.text()).toContain(`Keys for service ${APP}.`);
  expect(s.button("Delete")!.props.disabled).toBe(true);
  await s.click("List keys");
  expect(s.text()).toContain(JSON.stringify('Keys for service "\\u0020auth\\u0020".'));
  expect(calls.at(-1)?.options).toEqual({ format: "keychain-access", service: " auth " });
  expect(s.button("Delete")!.props.disabled).toBe(false);
});

test("a multiline paste blocks writes until both identifiers are corrected", async () => {
  const { client, calls } = keychainClient({}, ["token"]);
  const s = await setup(client);
  await s.choose("generic-password");
  await s.type("Keychain service", "auth");
  await s.click("List keys");
  await s.type("Keychain service", "other");
  await s.type("Keychain key", "token");
  await s.type("Keychain value", "synthetic");

  expect(await s.paste("Keychain service", "auth\r\nv2")).toBe(true);
  expect(await s.paste("Keychain key", "token\nv2")).toBe(true);
  expect(s.text()).toContain("Enter a service on one line.");
  expect(s.text()).toContain("Enter a key on one line.");
  expect(s.button("List keys")!.props.disabled).toBe(true);
  expect(s.button("Set")!.props.disabled).toBe(true);
  expect(s.button("Set and relaunch")!.props.disabled).toBe(true);
  expect(s.button("Delete")!.props.disabled).toBe(true);
  const before = calls.length;
  await s.click("Set");
  await act(async () => s.field("Keychain service").props.onKeyDown({ key: "Enter" }));
  await act(async () => s.field("Keychain key").props.onKeyDown({ key: "Enter" }));
  expect(calls.length).toBe(before);

  await s.type("Keychain service", " auth ");
  expect(s.button("Set")!.props.disabled).toBe(true);
  expect(await s.paste("Keychain key", " token ")).toBe(false);
  await s.type("Keychain key", " token ");
  expect(s.button("Set")!.props.disabled).toBe(false);
  await s.click("Set");
  expect(calls.find((call) => call.fn === "set")).toMatchObject({
    arg: { " token ": "synthetic" },
    options: { format: "generic-password", service: " auth " },
  });
});

test("a new format drops the note of a write in the old one", async () => {
  const { client } = keychainClient();
  const s = await setup(client);
  await s.choose("generic-password");
  await s.click("Set");
  expect(s.text()).toContain("Enter the service.");
  await s.choose("expo-secure-store");
  expect(s.text()).not.toContain("Enter the service.");
});

test("a format that needs a service asks for one before it lists or sets", async () => {
  const { client, calls } = keychainClient({}, ["token"]);
  const s = await setup(client);
  await s.choose("generic-password");
  expect(s.text()).toContain("Enter the service, then choose List keys or press Enter.");
  await s.type("Keychain key", "token");
  await s.click("Set");
  expect(s.text()).toContain("Enter the service.");
  // Only the first SecureStore list ran: nothing was listed or set without a service.
  expect(calls).toEqual([{ fn: "list", appId: APP, options: { format: "expo-secure-store" } }]);

  await s.type("Keychain service", "com.example.auth");
  expect(s.text()).not.toContain("Enter the service.");
  await act(async () =>
    s.field("Keychain service").props.onKeyDown({ key: "Enter", preventDefault() {} }),
  );
  await s.click("Set");
  expect(calls.find((call) => call.fn === "set")?.options).toEqual({
    format: "generic-password",
    service: "com.example.auth",
    relaunch: false,
  });
  expect(calls.at(-1)).toEqual({
    fn: "list",
    appId: APP,
    options: { format: "generic-password", service: "com.example.auth" },
  });
});

test("react-native-keychain uses Username only when setting a service's password", async () => {
  const { client, calls } = keychainClient({}, ["com.example.app"]);
  const s = await setup(client);
  await s.choose("react-native-keychain");
  const options = { format: "react-native-keychain" };
  expect(s.text()).toContain("Username");
  expect(s.text()).not.toContain("Keys for service");
  expect(s.text()).toContain("Set and Delete clear its local items");
  await s.type("Keychain key", "com.example.app");
  await s.type("Keychain value", "pw");

  expect(await s.paste("Keychain username", "al\nice")).toBe(true);
  expect(s.text()).toContain("Enter a username on one line.");
  expect(s.button("Set")!.props.disabled).toBe(true);
  expect(s.button("Delete")!.props.disabled).toBe(false);

  await s.type("Keychain username", " alice ");
  const before = calls.length;
  await act(async () => s.field("Keychain username").props.onKeyDown({ key: "Enter" }));
  expect(calls).toHaveLength(before);
  expect(s.button("List keys")).toBeUndefined();
  expect(s.button("Delete")!.props.disabled).toBe(false);
  await s.click("Set");
  expect(calls.find((call) => call.fn === "set")).toMatchObject({
    arg: { "com.example.app": "pw" },
    options: { ...options, username: " alice ", relaunch: false },
  });
  expect(calls.at(-1)).toEqual({ fn: "list", appId: APP, options });
  await s.click("Delete");
  expect(calls.find((call) => call.fn === "delete")).toEqual({
    fn: "delete",
    appId: APP,
    arg: ["com.example.app"],
    options,
  });
});

test("sets every key of a pasted JSON object", async () => {
  const { client, calls } = keychainClient();
  const s = await setup(client);
  await s.type("Keychain value", '{"a":"1","b":"2"}');
  await s.click("Set");
  expect(calls.find((call) => call.fn === "set")?.arg).toEqual({ a: "1", b: "2" });
  expect(s.text()).toContain("Set 2 keys in com.example.app.");
});

test("clears a draft when another app comes to the foreground", async () => {
  const { client, calls } = keychainClient();
  const s = await setup(client);
  await s.type("Keychain key", "accessToken");
  await s.type("Keychain value", "test-a");
  await s.type("Keychain service", "app-a");
  await s.rerender({ ...client, foregroundApp: { id: "com.example.second" } });
  expect(s.field("Keychain key").props.value).toBe("");
  expect(s.field("Keychain value").props.value).toBe("");
  expect(s.field("Keychain service").props.value).toBe("");
  await s.click("Set");
  expect(calls.filter(({ fn }) => fn === "set")).toEqual([]);
});

test("a finished write does not replace a new form for the same app", async () => {
  const { promise, resolve } = Promise.withResolvers<KeychainWriteResult>();
  const { client, calls } = keychainClient({ setKeychainValues: () => promise });
  const s = await setup(client);
  await s.choose("generic-password");
  await s.type("Keychain service", "auth");
  await s.type("Keychain key", "token");
  await s.click("Set");

  await s.rerender({ ...client, foregroundApp: { id: "com.example.second" } });
  await s.rerender(client);
  await act(async () =>
    resolve({ applied: true, keys: [{ key: "token", status: 0, ok: true, message: "ok" }] }),
  );

  expect(s.field("Keychain service").props.value).toBe("");
  expect(calls.filter(({ fn, appId }) => fn === "list" && appId === APP).at(-1)?.options).toEqual({
    format: "expo-secure-store",
  });
  expect(s.text()).toContain("Set token in com.example.app.");
});

test("keeps the result of a relaunch while the foreground app changes", async () => {
  let finish: (result: KeychainWriteResult) => void = () => {};
  const { client, calls } = keychainClient({
    setKeychainValues: (appId, values, options) => {
      calls.push({ fn: "set", appId, arg: values, options });
      return new Promise((resolve) => (finish = resolve));
    },
  });
  const s = await setup(client);
  await s.type("Keychain key", "accessToken");
  await s.type("Keychain value", "tok");
  await s.click("Set and relaunch");
  expect(s.text()).toContain("Setting and restarting the app…");
  expect(s.field("Keychain value").props.disabled).toBe(true);
  await s.rerender({ ...client, foregroundApp: { id: "com.apple.springboard" } } as DeviceClient);
  await act(async () =>
    finish({ applied: true, keys: [{ key: "accessToken", status: 0, ok: true, message: "ok" }] }),
  );
  expect(calls.find((call) => call.fn === "set")).toMatchObject({
    appId: APP,
    options: { format: "expo-secure-store", relaunch: true },
  });
  // The home screen has no keychain of its own, so nothing listed it.
  expect(calls.filter((call) => call.appId !== APP)).toEqual([]);
  expect(s.text()).toContain("Set accessToken in com.example.app. The app restarted.");
});

test("asks users to verify an unconfirmed write", async () => {
  const { client } = keychainClient({ setKeychainValues: async () => ({ applied: false }) });
  const s = await setup(client);
  await s.type("Keychain key", "a");
  await s.click("Set");
  expect(s.text()).toContain(
    "The app did not confirm the change. Verify it in the app before retrying.",
  );
});

test("shows a withdrawn SecureStore delete as a failure", async () => {
  const { client } = keychainClient(
    {
      deleteKeychainValues: async () => {
        throw new Error("The Keychain helper did not answer, so the delete was withdrawn.");
      },
    },
    ["a"],
  );
  const s = await setup(client);
  await s.click("Delete");
  expect(s.text()).toContain(
    "com.example.app: The Keychain helper did not answer, so the delete was withdrawn.",
  );
  expect(s.button("Delete")).toBeDefined();
});

test("keeps the form and shows a key that failed", async () => {
  const { client } = keychainClient({
    setKeychainValues: async () => ({
      applied: true,
      keys: [{ key: "a", status: -34018, ok: false, message: "no keychain entitlement" }],
    }),
  });
  const s = await setup(client);
  await s.type("Keychain key", "a");
  await s.type("Keychain value", "keep-me");
  await s.click("Set");
  expect(s.text()).toContain("a: no keychain entitlement");
  expect(s.text()).toContain("keep-me");
});

test("ignores the keys of a list that the app or the query replaced", async () => {
  let finishFirst: (keys: string[]) => void = () => {};
  let first = true;
  const { client } = keychainClient({
    listKeychainKeys: (_appId, options) =>
      first
        ? ((first = false), new Promise((resolve) => (finishFirst = resolve)))
        : Promise.resolve([`new-${(options as { service?: string }).service}`]),
  });
  const s = await setup(client);
  await s.type("Keychain service", "auth");
  await act(async () => s.field("Keychain service").props.onKeyDown({ key: "Enter" }));
  await act(async () => finishFirst(["stale"]));
  expect(s.text()).toContain("new-auth");
  expect(s.text()).not.toContain("stale");
});

test("shows a list failure with Retry", async () => {
  let fail = true;
  const { client } = keychainClient({
    listKeychainKeys: async () => {
      if (fail) throw new Error("com.example.app did not answer.");
      return ["a"];
    },
  });
  const s = await setup(client);
  expect(s.text()).toContain("did not answer");
  fail = false;
  await s.click("Retry");
  expect(s.text()).toContain('"a"');
});

describe("parseKeychainDraft", () => {
  test("takes a key and its value, or a JSON object of strings", () => {
    expect(parseKeychainDraft(" token ", "")).toEqual({ ok: true, values: { " token ": "" } });
    expect(parseKeychainDraft("", '{"a":"1"}')).toEqual({ ok: true, values: { a: "1" } });
    expect(parseKeychainDraft(" ", '{"a":"1"}')).toEqual({ ok: true, values: { a: "1" } });
  });

  test("refuses anything else without a key", () => {
    for (const value of ["", "tok", "[]", "{}", '{"a":1}']) {
      expect(parseKeychainDraft("", value).ok).toBe(false);
    }
  });
});

test("describeKeychainWrite reports the keys serve-sim marked ok", () => {
  const notFound = { key: "a", status: -25300, message: "not found" };
  expect(
    describeKeychainWrite(
      "delete",
      { applied: true, keys: [{ ...notFound, ok: true }] },
      false,
      "x",
    ),
  ).toEqual({ note: "Deleted a in x.", error: null });
  expect(
    describeKeychainWrite("set", { applied: true, keys: [{ ...notFound, ok: false }] }, false, "x"),
  ).toEqual({ note: null, error: "a: not found" });
});

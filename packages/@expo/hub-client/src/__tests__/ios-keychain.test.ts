import { describe, expect, test } from "bun:test";

import { type HostActionOptions, type HostActionParams, type HostActionResult } from "../exec-ws";
import {
  deleteIosKeychainValues,
  listIosKeychainKeys,
  setIosKeychainValues,
} from "../ios-keychain";
import { type KeychainWriteResult } from "../types";

const UDID = "ABC-123";
const APP = "com.example.app";

const reply = (stdout: unknown, exitCode = 0, stderr = ""): HostActionResult => ({
  stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout),
  stderr,
  exitCode,
});

function fakeRun(result: HostActionResult) {
  const calls: Array<{ action: string; params?: HostActionParams; options?: HostActionOptions }> =
    [];
  const run = async (
    action: string,
    params?: HostActionParams,
    options?: HostActionOptions,
  ): Promise<HostActionResult> => {
    calls.push({ action, params, options });
    return result;
  };
  return { run, calls };
}

const APPLIED: KeychainWriteResult = {
  applied: true,
  keys: [{ key: "accessToken", status: 0, ok: true, message: "ok" }],
};

describe("setIosKeychainValues", () => {
  test("sends the values as parameters and returns per-key results", async () => {
    const { run, calls } = fakeRun(reply(APPLIED));
    expect(await setIosKeychainValues(run, UDID, APP, { accessToken: "tok" })).toEqual(APPLIED);
    expect(calls).toEqual([
      {
        action: "keychain.set",
        params: { udid: UDID, bundleId: APP, values: { accessToken: "tok" }, relaunch: false },
        options: { timeoutMs: 120_000 },
      },
    ]);
  });

  test("waits longer for a relaunch and passes keychainService", async () => {
    const { run, calls } = fakeRun(reply(APPLIED));
    await setIosKeychainValues(run, UDID, APP, { a: "1" }, { relaunch: true, service: "auth" });
    expect(calls[0]).toMatchObject({
      params: { service: "auth", relaunch: true },
      options: { timeoutMs: 300_000 },
    });
  });

  test("passes react-native-keychain's username", async () => {
    const { run, calls } = fakeRun(reply(APPLIED));
    await setIosKeychainValues(
      run,
      UDID,
      APP,
      { [APP]: "pw" },
      { format: "react-native-keychain", username: "alice" },
    );
    expect(calls[0]?.params).toMatchObject({ format: "react-native-keychain", username: "alice" });
  });

  test("keeps the submitted values while the transport waits to send", async () => {
    const values = { accessToken: "original" };
    const run = async (_action: string, params?: HostActionParams) => {
      await Promise.resolve();
      expect(params?.values).toEqual({ accessToken: "original" });
      return reply(APPLIED);
    };
    const result = setIosKeychainValues(run, UDID, APP, values);
    values.accessToken = "changed";
    expect(await result).toEqual(APPLIED);
  });

  test("passes keychain-swift's key prefix", async () => {
    const { run, calls } = fakeRun(reply({ keys: [] }));
    await listIosKeychainKeys(run, UDID, APP, { format: "keychain-swift", keyPrefix: "app_" });
    expect(calls[0]?.params).toMatchObject({ format: "keychain-swift", keyPrefix: "app_" });
  });

  test("passes the format", async () => {
    const { run, calls } = fakeRun(reply(APPLIED));
    await setIosKeychainValues(
      run,
      UDID,
      APP,
      { a: "1" },
      { format: "generic-password", service: "svc" },
    );
    expect(calls[0]?.params).toMatchObject({ format: "generic-password", service: "svc" });
  });

  test("returns per-key failures that also failed the action", async () => {
    const failed: KeychainWriteResult = {
      applied: true,
      keys: [{ key: "a", status: -34018, ok: false, message: "no entitlement" }],
    };
    const { run } = fakeRun(reply(failed, 1));
    expect(await setIosKeychainValues(run, UDID, APP, { a: "1" })).toEqual(failed);
  });

  test("preserves an unconfirmed result from an earlier preview", async () => {
    const { run } = fakeRun(reply({ applied: false }));
    expect(await setIosKeychainValues(run, UDID, APP, { a: "1" })).toEqual({ applied: false });
  });

  test("surfaces the current preview's refusal when the app is closed", async () => {
    const { run } = fakeRun(reply("", 1, `App ${APP} did not answer. Open it and retry.`));
    await expect(setIosKeychainValues(run, UDID, APP, { a: "1" })).rejects.toThrow(
      "Open it and retry.",
    );
  });

  test("rejects with serve-sim's last error line", async () => {
    const { run } = fakeRun(reply("", 1, "first\nKeychain access is unavailable.\n"));
    await expect(setIosKeychainValues(run, UDID, APP, { a: "1" })).rejects.toThrow(
      "Keychain access is unavailable.",
    );
  });
});

for (const lost of ["exec-ws timeout", "exec-ws closed", "exec-ws error"]) {
  test(`an unconfirmed write (${lost}) asks for verification before retry`, async () => {
    const run = async (): Promise<HostActionResult> => {
      throw new Error(lost);
    };
    await expect(setIosKeychainValues(run, UDID, APP, { a: "1" })).rejects.toThrow(
      "serve-sim did not confirm the change. Verify it in the app before retrying.",
    );
  });
}

describe("deleteIosKeychainValues", () => {
  test("sends the exact keys, format, and service for deletion", async () => {
    const { run, calls } = fakeRun(reply(APPLIED));
    const options = { format: "generic-password", service: " auth " } as const;
    await deleteIosKeychainValues(run, UDID, APP, [" accessToken "], options);
    expect(calls[0]).toMatchObject({
      action: "keychain.delete",
      params: { udid: UDID, bundleId: APP, keys: [" accessToken "], relaunch: false, ...options },
    });
  });
});

describe("listIosKeychainKeys", () => {
  test("returns the keys for the exact format and service", async () => {
    const { run, calls } = fakeRun(reply({ keys: ["a", " b "] }));
    const options = { format: "generic-password", service: " auth " } as const;
    expect(await listIosKeychainKeys(run, UDID, APP, options)).toEqual(["a", " b "]);
    expect(calls[0]).toMatchObject({
      action: "keychain.list",
      params: { udid: UDID, bundleId: APP, ...options },
    });
  });

  test("rejects when the app did not answer or the reply is unreadable", async () => {
    await expect(
      listIosKeychainKeys(fakeRun(reply("", 1, "com.example.app did not answer.")).run, UDID, APP),
    ).rejects.toThrow("did not answer");
    await expect(listIosKeychainKeys(fakeRun(reply({ keys: [1] })).run, UDID, APP)).rejects.toThrow(
      "unreadable",
    );
  });
});

test("a malformed write reply rejects with serve-sim's error or a fallback", async () => {
  for (const stdout of [
    "nope",
    { applied: true, keys: [{ key: "a", status: 0, message: "ok" }] },
  ]) {
    await expect(
      setIosKeychainValues(fakeRun(reply(stdout, 1)).run, UDID, APP, { a: "1" }),
    ).rejects.toThrow("Could not set the keychain values.");
  }
});

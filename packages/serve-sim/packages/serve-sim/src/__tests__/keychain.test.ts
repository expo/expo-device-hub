import { describe, expect, spyOn, test } from "bun:test";
import {
  describeKeychainStatus,
  keychainDeleteOperations,
  keychainKeys,
  keychainSetOperations,
  listKeychainKeys,
} from "../keychain";
import { parseKeychainEntries } from "../keychain-cli";
import * as simKeychain from "../sim-keychain";

const b64 = (text: string) => Buffer.from(text).toString("base64");

describe("expo-secure-store format", () => {
  test("set writes the attributes SecureStore reads first", () => {
    expect(keychainSetOperations("expo-secure-store", [["accessToken", "tok"]], {})).toEqual([
      {
        op: "set",
        service: "app:no-auth",
        account: b64("accessToken"),
        generic: b64("accessToken"),
        attributesAsData: true,
        data: b64("tok"),
        accessible: "whenUnlocked",
        replaces: [
          {
            service: "app:auth",
            account: b64("accessToken"),
            generic: b64("accessToken"),
            attributesAsData: true,
          },
          {
            service: "app",
            account: b64("accessToken"),
            generic: b64("accessToken"),
            attributesAsData: true,
          },
        ],
      },
    ]);
  });

  test("set honors keychainService, access group, and accessible", () => {
    const [operation] = keychainSetOperations("expo-secure-store", [["k", "v"]], {
      service: "auth",
      accessGroup: "TEAM.group",
      accessible: "afterFirstUnlock",
    });
    expect(operation).toMatchObject({
      service: "auth:no-auth",
      accessGroup: "TEAM.group",
      accessible: "afterFirstUnlock",
    });
  });

  test("delete sends all aliases for each SecureStore key together", () => {
    const operations = keychainDeleteOperations("expo-secure-store", ["k", "other"], {
      accessGroup: "TEAM.group",
    });
    expect(operations).toEqual(
      ["k", "other"].map((key) => ({
        op: "delete-aliases",
        items: ["app:no-auth", "app:auth", "app"].map((service) => ({
          service,
          account: b64(key),
          generic: b64(key),
          attributesAsData: true,
          accessGroup: "TEAM.group",
        })),
      })),
    );
  });

  test("refuses keys SecureStore refuses", () => {
    expect(() => keychainSetOperations("expo-secure-store", [["a b", "v"]], {})).toThrow(
      "expo-secure-store keys contain only",
    );
  });

  test("lists keys from its services only, once each", () => {
    const items = [
      { service: "app:no-auth", account: b64("b") },
      { service: "app", account: b64("a") },
      { service: "app:auth", account: b64("b") },
      { service: "other", account: b64("c") },
    ];
    expect(keychainKeys("expo-secure-store", items, {})).toEqual(["a", "b"]);
  });
});

describe("generic-password format", () => {
  test("stores the key as a string account in the given service", () => {
    expect(
      keychainSetOperations("generic-password", [["user", "pw"]], { service: "com.example" }),
    ).toEqual([
      {
        op: "set",
        service: "com.example",
        account: b64("user"),
        data: b64("pw"),
        accessible: "afterFirstUnlock",
      },
    ]);
  });

  test("needs a service, and refuses an empty one", () => {
    expect(() => keychainSetOperations("generic-password", [["user", "pw"]], {})).toThrow(
      "The generic-password format needs a service.",
    );
    expect(() =>
      keychainSetOperations("generic-password", [["user", "pw"]], { service: "" }),
    ).toThrow("A service cannot be empty.");
  });

  test("stores no username", () => {
    expect(() =>
      keychainSetOperations("generic-password", [["user", "pw"]], { service: "s", username: "u" }),
    ).toThrow("The generic-password format takes no username.");
  });

  test("lists only string accounts in its service", () => {
    const items = [
      { service: "com.example", account: b64("user"), accountAsData: false },
      { service: "com.example", account: b64("data-key"), accountAsData: true },
      { service: "other", account: b64("else") },
    ];
    expect(keychainKeys("generic-password", items, { service: "com.example" })).toEqual(["user"]);
  });
});

describe("keychain-access format", () => {
  test("stores the key as a string account in the service, the bundle ID by default", () => {
    const set = (options: object) =>
      keychainSetOperations("keychain-access", [["token", "v"]], {
        bundleId: "com.example.app",
        ...options,
      });
    expect(set({})).toEqual([
      {
        op: "set",
        service: "com.example.app",
        account: b64("token"),
        data: b64("v"),
        accessible: "afterFirstUnlock",
      },
    ]);
    expect(set({ service: "auth" })[0]).toMatchObject({ service: "auth" });
  });

  test("lists only the string accounts in its service", () => {
    const items = [
      { service: "com.example.app", account: b64("a"), accountAsData: false },
      { service: "com.example.app", account: b64("data"), accountAsData: true },
      { service: "other", account: b64("b"), accountAsData: false },
    ];
    expect(keychainKeys("keychain-access", items, { bundleId: "com.example.app" })).toEqual(["a"]);
    // A service given in its place hides the items in the bundle ID's service.
    expect(
      keychainKeys("keychain-access", items, { bundleId: "com.example.app", service: "other" }),
    ).toEqual(["b"]);
  });

  test("delete removes the key's account in its service", () => {
    expect(
      keychainDeleteOperations("keychain-access", ["token"], { bundleId: "com.example.app" }),
    ).toEqual([{ op: "delete", service: "com.example.app", account: b64("token") }]);
  });

  test("needs a service or the bundle ID", () => {
    expect(() => keychainSetOperations("keychain-access", [["token", "v"]], {})).toThrow(
      "The keychain-access format needs a service or the app's bundle ID.",
    );
  });
});

describe("keychain-swift format", () => {
  test("set clears the prefixed account in every service, then writes it without a service", () => {
    expect(
      keychainSetOperations("keychain-swift", [["token", "v"]], { keyPrefix: "app_" }),
    ).toEqual([
      {
        op: "clear-set",
        clears: [{ account: b64("app_token") }],
        account: b64("app_token"),
        data: b64("v"),
        accessible: "whenUnlocked",
      },
    ]);
    expect(keychainDeleteOperations("keychain-swift", ["token"], {})).toEqual([
      { op: "delete", account: b64("token") },
    ]);
  });

  test("lists its own items without the prefix", () => {
    const items = [
      { service: "", account: b64("app_a"), accountAsData: false },
      { service: "", account: b64("app_"), accountAsData: false },
      { service: "", account: b64("b"), accountAsData: false },
      { service: "svc", account: b64("app_c"), accountAsData: false },
      { service: "", account: b64("app_data"), accountAsData: true },
    ];
    expect(keychainKeys("keychain-swift", items, { keyPrefix: "app_" })).toEqual(["a"]);
    expect(keychainKeys("keychain-swift", items, {})).toEqual(["app_", "app_a", "b"]);
  });

  test("a matching service-less item needs typed account metadata", () => {
    expect(() =>
      keychainKeys("keychain-swift", [{ service: "", account: b64("app_token") }], {
        keyPrefix: "app_",
      }),
    ).toThrow("Reopen the app in an up-to-date serve-sim session");
  });

  test("takes a key prefix, which other formats refuse", () => {
    expect(() =>
      keychainSetOperations("expo-secure-store", [["k", "v"]], { keyPrefix: "p" }),
    ).toThrow("The expo-secure-store format takes no key prefix.");
  });
});

describe("react-native-keychain format", () => {
  test("set empties the key's service, then stores the username and password in it", () => {
    expect(
      keychainSetOperations("react-native-keychain", [["com.example.app", "pw"]], {
        username: "alice",
      }),
    ).toEqual([
      {
        op: "clear-set",
        clears: [{ service: "com.example.app" }],
        service: "com.example.app",
        account: b64("alice"),
        data: b64("pw"),
        accessible: "afterFirstUnlock",
      },
    ]);
    const [operation] = keychainSetOperations("react-native-keychain", [["svc", "pw"]], {
      accessGroup: "TEAM.group",
    });
    // No username: react-native-keychain then stores an empty account.
    expect(operation).toMatchObject({
      account: "",
      accessGroup: "TEAM.group",
      clears: [{ service: "svc", accessGroup: "TEAM.group" }],
    });
  });

  test("delete removes every item in the key's service", () => {
    expect(keychainDeleteOperations("react-native-keychain", ["svc"], {})).toEqual([
      { op: "delete-service", service: "svc" },
    ]);
  });

  test("lists services, as getAllGenericPasswordServices does", () => {
    const items = [
      { service: "svc", account: b64("alice") },
      { service: "app:no-auth", account: b64("k") },
      { service: "svc", account: b64("bob") },
      { service: "", account: b64("swift") },
    ];
    expect(keychainKeys("react-native-keychain", items, {})).toEqual(["app:no-auth", "svc"]);
  });

  test("its keys are services, so it takes no service", () => {
    expect(() =>
      keychainSetOperations("react-native-keychain", [["svc", "pw"]], { service: "x" }),
    ).toThrow("The react-native-keychain format takes no service.");
  });
});

test("statuses read as words", () => {
  expect(describeKeychainStatus(0)).toBe("ok");
  expect(describeKeychainStatus(-34018)).toContain("no keychain entitlement");
  expect(describeKeychainStatus(-1)).toBe("keychain error -1");
  expect(describeKeychainStatus(-50, "unknown op")).toContain(
    "Update and restart serve-sim, then reopen the app",
  );
});

describe("parseKeychainEntries", () => {
  test("reads key=value pairs, keeping = inside values", () => {
    expect(parseKeychainEntries(["a=1", "b=x=y"], null)).toEqual([
      ["a", "1"],
      ["b", "x=y"],
    ]);
  });

  test("lets the file override a pair with the same key", () => {
    expect(parseKeychainEntries(["a=1"], '{"a":"2","b":"3"}')).toEqual([
      ["a", "2"],
      ["b", "3"],
    ]);
  });

  test("refuses malformed input", () => {
    expect(() => parseKeychainEntries(["a=1", "secret-token"], null)).toThrow(
      "Expected key=value in entry 2.",
    );
    expect(() => parseKeychainEntries(["secret-token"], null)).not.toThrow("secret-token");
    expect(() => parseKeychainEntries([], '{"a":1}')).toThrow("JSON object of string");
    expect(() => parseKeychainEntries([], "not json")).toThrow("JSON object of string");
    expect(() => parseKeychainEntries([], null)).toThrow("Pass key=value pairs");
  });
});

test("rejects an explicitly empty access group for set, delete, and list", async () => {
  const options = { accessGroup: "" };
  const format = "expo-secure-store";
  expect(() => keychainSetOperations(format, [["token", "test"]], options)).toThrow(
    "An access group cannot be empty",
  );
  expect(() => keychainDeleteOperations(format, ["token"], options)).toThrow(
    "An access group cannot be empty",
  );
  await expect(
    listKeychainKeys({ format, options, udid: "device", bundleId: "com.example.app" }),
  ).rejects.toThrow("An access group cannot be empty");
});

test.each([
  { format: "generic-password", service: "auth", services: ["auth"] },
  {
    format: "expo-secure-store",
    service: "auth",
    services: ["auth:no-auth", "auth:auth", "auth"],
  },
  { format: "keychain-access", service: "auth", services: ["auth"] },
  { format: "keychain-access", service: undefined, services: ["com.example.app"] },
] as const)(
  "scopes native listing for $format with service $service",
  async ({ format, service, services }) => {
    const accessGroup = "TEAM.group";
    const run = spyOn(simKeychain, "runKeychainOperations").mockImplementation(
      async (_udid, _bundleId, operations) => ({
        applied: true,
        results: operations.map((operation) => {
          if (operation.op !== "list" || !operation.service) {
            return { status: -50, error: "keychain list exceeds the answer size limit" };
          }
          return {
            status: 0,
            items: [
              {
                service: operation.service,
                account: b64("token"),
                accountAsData: format === "expo-secure-store",
              },
            ],
          };
        }),
      }),
    );
    try {
      expect(
        await listKeychainKeys({
          udid: "device",
          bundleId: "com.example.app",
          format,
          options: { service, accessGroup },
        }),
      ).toEqual(["token"]);
      expect(run).toHaveBeenCalledWith(
        "device",
        "com.example.app",
        services.map((service) => ({ op: "list", service, accessGroup })),
        { relaunch: false },
      );
    } finally {
      run.mockRestore();
    }
  },
);

import {
  runKeychainOperations,
  type KeychainAccessible,
  type KeychainItemAttributes,
  type KeychainListedItem,
  type KeychainOperation,
  type KeychainResult,
  type KeychainService,
} from "./sim-keychain";

// errSec* values from Security/SecBase.h.
const SUCCESS = 0;
const NOT_FOUND = -25300;
const INVALID_ATTRIBUTES = -50;
const STATUS_MESSAGES: Record<number, string> = {
  [-25299]: "an item with these attributes already exists",
  [NOT_FOUND]: "not found",
  [-34018]:
    "the app has no keychain entitlement or may not use this access group; build it with Xcode or EAS",
  [INVALID_ATTRIBUTES]: "invalid attributes",
};

export function describeKeychainStatus(status: number, error?: string): string {
  // Recognize the helper's ambiguity result without displaying app-provided error text.
  if (status === INVALID_ATTRIBUTES && error === "select an accessGroup for this item") {
    return "multiple access groups match this item. Specify --access-group in the CLI or accessGroup in Controls";
  }
  if (status === INVALID_ATTRIBUTES && error === "keychain list exceeds the answer size limit") {
    return "too many matching items to list. Choose a narrower service, key prefix, or access group";
  }
  if (
    status === INVALID_ATTRIBUTES &&
    (error === "unknown op" || error === "needs a service string")
  ) {
    return "the app's Keychain helper is out of date. Update and restart serve-sim, then reopen the app";
  }
  return status === SUCCESS ? "ok" : (STATUS_MESSAGES[status] ?? `keychain error ${status}`);
}

export const KEYCHAIN_FORMATS = [
  "expo-secure-store",
  "generic-password",
  "react-native-keychain",
  "keychain-access",
  "keychain-swift",
] as const;
export type KeychainFormatName = (typeof KEYCHAIN_FORMATS)[number];

export interface KeychainFormatOptions {
  /**
   * expo-secure-store: its `keychainService` option. generic-password: the item's service.
   * keychain-access: `Keychain(service:)`, the bundle ID when omitted.
   */
  service?: string;
  /** react-native-keychain: the username stored with each password; empty when omitted. */
  username?: string;
  /** keychain-swift: `KeychainSwift(keyPrefix:)`, which the library puts before each key. */
  keyPrefix?: string;
  /** The app, from the target: keychain-access uses it when no service is given. */
  bundleId?: string;
  accessGroup?: string;
  accessible?: KeychainAccessible;
}

/** How one library lays out a string key/value pair as keychain attributes. */
interface KeychainFormat {
  /** Whether the format takes a service, and whether it needs one. */
  service: "required" | "optional" | "none";
  /** The one option only some formats take, if this format takes it. */
  option?: "username" | "keyPrefix";
  /**
   * Every place the library may store `key`. `set` writes the first and, once that succeeds,
   * removes the others, as the library's own write does; `delete` removes all of them.
   */
  places(key: string, options: KeychainFormatOptions): KeychainItemAttributes[];
  /**
   * Everything `key` covers, in a library whose write first deletes more than the key's own item:
   * `set` deletes it before the write, and `delete` deletes it in place of `places`.
   */
  clearService?(key: string, options: KeychainFormatOptions): KeychainService;
  /** Clear all local items for the target account across services before adding it. */
  clearAccountBeforeSet?: boolean;
  /** The key a listed item holds, or null when the item is not this format's. */
  keyOf(item: KeychainListedItem, options: KeychainFormatOptions): string | null;
  defaultAccessible: KeychainAccessible;
  checkKey(key: string): string | null;
}

const b64 = (text: string) => Buffer.from(text, "utf-8").toString("base64");
const fromB64 = (value: string) => Buffer.from(value, "base64").toString("utf-8");
const nonEmpty = (key: string) => (key.length > 0 ? null : "Keys cannot be empty.");
// A Unicode-aware character class matches only unpaired surrogates here.
const malformedUnicode = /[\uD800-\uDFFF]/u;

function withGroup<T extends object>(
  attributes: T,
  options: KeychainFormatOptions,
): T & { accessGroup?: string } {
  return options.accessGroup ? { ...attributes, accessGroup: options.accessGroup } : attributes;
}

// Mirrors expo-secure-store's SecureStoreModule.swift `query(with:options:requireAuthentication:)`:
// reads try `<service>:no-auth`, then `<service>:auth`, then the legacy `<service>`. Its `set`
// deletes the other two after a successful add.
const expoServices = ({ service = "app" }: KeychainFormatOptions) => [
  `${service}:no-auth`,
  `${service}:auth`,
  service,
];

const expoSecureStore: KeychainFormat = {
  service: "optional",
  places(key, options) {
    const account = b64(key);
    return expoServices(options).map((service) =>
      withGroup({ service, account, generic: account, attributesAsData: true }, options),
    );
  },
  keyOf: (item, options) =>
    item.accountAsData !== false && expoServices(options).includes(item.service)
      ? fromB64(item.account)
      : null,
  defaultAccessible: "whenUnlocked",
  checkKey(key) {
    // expo-secure-store refuses other keys before it reaches the keychain.
    return /^[\w.-]+$/.test(key)
      ? null
      : `expo-secure-store keys contain only letters, digits, ".", "-", and "_": ${JSON.stringify(key)}`;
  },
};

// @ref LLP 0020#formats-the-cli-and-host-actions — list the string accounts mutations target.
function isStringAccount(item: KeychainListedItem, formatLabel: string): boolean {
  if (item.accountAsData === undefined) {
    throw new Error(
      `Reopen the app in an up-to-date serve-sim session to list ${formatLabel} keys.`,
    );
  }
  return !item.accountAsData;
}

/** The key as a string account in one service, as most Swift and Objective-C wrappers store it. */
function accountInService(
  serviceOf: (options: KeychainFormatOptions) => string,
  formatLabel: string,
): Pick<KeychainFormat, "places" | "keyOf"> {
  return {
    places: (key, options) => [
      withGroup({ service: serviceOf(options), account: b64(key) }, options),
    ],
    keyOf(item, options) {
      if (item.service !== serviceOf(options) || !isStringAccount(item, formatLabel)) return null;
      return fromB64(item.account);
    },
  };
}

const genericPassword: KeychainFormat = {
  service: "required",
  ...accountInService((options) => options.service!, "generic-password"),
  defaultAccessible: "afterFirstUnlock",
  checkKey: nonEmpty,
};

function keychainAccessService(options: KeychainFormatOptions): string {
  const service = options.service ?? options.bundleId;
  if (!service)
    throw new Error("The keychain-access format needs a service or the app's bundle ID.");
  return service;
}

// Mirrors KeychainAccess's Keychain.swift (v4.2.2): `Keychain(service:)` stores the key as a string
// account in the service, and `Keychain()` uses the bundle ID. A set updates an existing item or
// adds one, and `allKeys()` lists the accounts in the service.
const keychainAccess: KeychainFormat = {
  service: "optional",
  ...accountInService(keychainAccessService, "KeychainAccess"),
  defaultAccessible: "afterFirstUnlock",
  checkKey: nonEmpty,
};

// Mirrors react-native-keychain's RNKeychainManager.m (v10) generic passwords: one credential per
// service, the username as a string account and the password as data. `setGenericPassword` deletes
// every item in the service before it adds, and `getAllGenericPasswordServices` lists services.
const reactNativeKeychain: KeychainFormat = {
  service: "none",
  option: "username",
  places: (key, options) => [
    withGroup({ service: key, account: b64(options.username ?? "") }, options),
  ],
  clearService: (key, options) => withGroup({ service: key }, options),
  // A key names a service, so an item without one, such as KeychainSwift's, is not listed.
  keyOf: (item) => item.service || null,
  defaultAccessible: "afterFirstUnlock",
  checkKey: nonEmpty,
};

// Mirrors KeychainSwift's KeychainSwift.swift (24.0.0): the key, after `keyPrefix`, as a string
// account with no service, and `whenUnlocked`. Reads match the account alone, and a set first
// deletes every item with that account, in any service. `allKeys` lists accounts.
const keychainSwift: KeychainFormat = {
  service: "none",
  option: "keyPrefix",
  places: (key, options) => [
    withGroup({ account: b64(`${options.keyPrefix ?? ""}${key}`) }, options),
  ],
  clearAccountBeforeSet: true,
  // Its own items have no service; other libraries' items with a matching account are left out.
  keyOf: (item, { keyPrefix = "" }) => {
    if (item.service !== "") return null;
    const account = fromB64(item.account);
    if (account.length <= keyPrefix.length || !account.startsWith(keyPrefix)) return null;
    return isStringAccount(item, "KeychainSwift") ? account.slice(keyPrefix.length) : null;
  },
  defaultAccessible: "whenUnlocked",
  checkKey: (key) => (malformedUnicode.test(key) ? "Key must be valid Unicode." : nonEmpty(key)),
};

const FORMATS: Record<KeychainFormatName, KeychainFormat> = {
  "expo-secure-store": expoSecureStore,
  "generic-password": genericPassword,
  "react-native-keychain": reactNativeKeychain,
  "keychain-access": keychainAccess,
  "keychain-swift": keychainSwift,
};

/** Refuses keys and options the format cannot store, before any request leaves. */
function assertKeychainRequest(
  format: KeychainFormatName,
  keys: string[],
  options: KeychainFormatOptions,
): void {
  const definition = FORMATS[format];
  if (options.accessGroup === "") throw new Error("An access group cannot be empty.");
  if (options.service === "") throw new Error("A service cannot be empty.");
  if (definition.service === "required" && options.service === undefined) {
    throw new Error(`The ${format} format needs a service.`);
  }
  if (definition.service === "none" && options.service !== undefined) {
    throw new Error(`The ${format} format takes no service.`);
  }
  for (const [option, label] of [
    ["username", "username"],
    ["keyPrefix", "key prefix"],
  ] as const) {
    if (options[option] !== undefined && definition.option !== option) {
      throw new Error(`The ${format} format takes no ${label}.`);
    }
  }
  if (options.keyPrefix !== undefined && malformedUnicode.test(options.keyPrefix)) {
    throw new Error("Key prefix must be valid Unicode.");
  }
  for (const key of keys) {
    const problem = definition.checkKey(key);
    if (problem) throw new Error(problem);
  }
}

export function keychainSetOperations(
  format: KeychainFormatName,
  entries: [key: string, value: string][],
  options: KeychainFormatOptions,
): KeychainOperation[] {
  const definition = FORMATS[format];
  assertKeychainRequest(
    format,
    entries.map(([key]) => key),
    options,
  );
  return entries.map(([key, value]) => {
    const [target, ...others] = definition.places(key, options);
    const item = {
      ...target!,
      data: b64(value),
      accessible: options.accessible ?? definition.defaultAccessible,
    };
    // @ref LLP 0020#the-mailbox — older helpers must refuse a clear they cannot perform.
    const clear = definition.clearAccountBeforeSet
      ? target
      : definition.clearService?.(key, options);
    if (clear) return { op: "clear-set", ...item, clears: [clear] };
    return { op: "set", ...item, ...(others.length > 0 ? { replaces: others } : {}) };
  });
}

/** One delete operation per key, in key order. */
export function keychainDeleteOperations(
  format: KeychainFormatName,
  keys: string[],
  options: KeychainFormatOptions,
): KeychainOperation[] {
  assertKeychainRequest(format, keys, options);
  const definition = FORMATS[format];
  return keys.map((key) => {
    if (definition.clearService)
      return { op: "delete-service", ...definition.clearService(key, options) };
    const items = definition.places(key, options);
    if (items.length === 1) return { op: "delete", ...items[0]! };
    return { op: "delete-aliases", items };
  });
}

/** The keys a format stored, from a `list` result, sorted and without duplicates. */
export function keychainKeys(
  format: KeychainFormatName,
  items: KeychainListedItem[],
  options: KeychainFormatOptions,
): string[] {
  const keys = items.flatMap((item) => FORMATS[format].keyOf(item, options) ?? []);
  return [...new Set(keys)].sort();
}

export interface KeychainTarget {
  udid: string;
  bundleId: string;
  format: KeychainFormatName;
  /** The format's options; the bundle ID comes from the target. */
  options: Omit<KeychainFormatOptions, "bundleId">;
}

export interface KeychainKeyResult {
  key: string;
  status: number;
  /** The key is set, or deleted; a delete of a key that did not exist counts. */
  ok: boolean;
  message: string;
}

/** An unanswered request is queued for up to one hour. */
export type KeychainWriteSummary =
  | { applied: true; keys: KeychainKeyResult[] }
  | { applied: false };

const formatOptions = (target: KeychainTarget): KeychainFormatOptions => ({
  ...target.options,
  bundleId: target.bundleId,
});

function keyResult(
  verb: "set" | "delete",
  key: string,
  { status, error }: KeychainResult,
): KeychainKeyResult {
  const ok = status === SUCCESS || (verb === "delete" && status === NOT_FOUND);
  return { key, status, ok, message: describeKeychainStatus(status, error) };
}

interface KeychainWriteOptions {
  relaunch?: boolean;
  keepQueued?: boolean;
}

const KEYCHAIN_NO_REPLY =
  "The app’s Keychain helper did not answer. Open the app or relaunch it and retry.";

export async function setKeychainValues(
  target: KeychainTarget,
  entries: [key: string, value: string][],
  { relaunch = false, keepQueued = true }: KeychainWriteOptions = {},
): Promise<KeychainWriteSummary> {
  const operations = keychainSetOperations(target.format, entries, formatOptions(target));
  // @ref LLP 0020#running-and-closed-apps — an older helper cannot apply a clear-set.
  const queue = keepQueued && operations.every(({ op }) => op === "set");
  const outcome = await runKeychainOperations(target.udid, target.bundleId, operations, {
    keepQueued: queue,
    relaunch,
  });
  if (!outcome.applied) {
    if (!keepQueued) throw new Error(KEYCHAIN_NO_REPLY);
    if (!queue) {
      throw new Error(
        "The Keychain helper did not answer, so the set was withdrawn. " +
          "Open the app in an up-to-date serve-sim session and retry, or pass --relaunch in the CLI.",
      );
    }
    return { applied: false };
  }
  return {
    applied: true,
    keys: entries.map(([key], index) => keyResult("set", key, outcome.results[index]!)),
  };
}

export async function deleteKeychainValues(
  target: KeychainTarget,
  keys: string[],
  { relaunch = false, keepQueued = true }: KeychainWriteOptions = {},
): Promise<KeychainWriteSummary> {
  const operations = keychainDeleteOperations(target.format, keys, formatOptions(target));
  // @ref LLP 0020#running-and-closed-apps — only a single-item delete can queue.
  const queue =
    keepQueued &&
    operations.every((operation) => operation.op === "delete" && operation.service !== undefined);
  const outcome = await runKeychainOperations(target.udid, target.bundleId, operations, {
    keepQueued: queue,
    relaunch,
  });
  if (!outcome.applied) {
    if (!keepQueued) throw new Error(KEYCHAIN_NO_REPLY);
    if (!queue) {
      throw new Error(
        "The Keychain helper did not answer, so the delete was withdrawn. " +
          "Open the app in an up-to-date serve-sim session and retry, or pass --relaunch in the CLI.",
      );
    }
    return { applied: false };
  }
  return {
    applied: true,
    keys: keys.map((key, index) => keyResult("delete", key, outcome.results[index]!)),
  };
}

export async function listKeychainKeys(target: KeychainTarget): Promise<string[]> {
  const options = formatOptions(target);
  assertKeychainRequest(target.format, [], options);
  const { accessGroup, service } = options;
  const services =
    target.format === "expo-secure-store"
      ? expoServices(options)
      : [target.format === "keychain-access" ? keychainAccessService(options) : service];
  // @ref LLP 0020#formats-the-cli-and-host-actions — old helpers must refuse the Swift list.
  const operations: KeychainOperation[] =
    target.format === "keychain-swift"
      ? [{ op: "list-service-less", keyPrefix: options.keyPrefix ?? "", accessGroup }]
      : services.map((service) => ({ op: "list", service, accessGroup }));
  const outcome = await runKeychainOperations(target.udid, target.bundleId, operations);
  if (!outcome.applied) {
    throw new Error(
      `${target.bundleId} did not answer. Open it in a serve-sim session and retry; an app ` +
        "opened before the session started needs a restart.",
    );
  }
  const items = outcome.results.flatMap(({ status, error, items }) => {
    if (status !== SUCCESS) {
      throw new Error(`Could not list keychain items: ${describeKeychainStatus(status, error)}.`);
    }
    return items ?? [];
  });
  return keychainKeys(target.format, items, options);
}

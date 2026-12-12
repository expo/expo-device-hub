import {
  type KeychainFormat,
  type KeychainOptions,
  type KeychainWriteResult,
} from "@expo/hub-client";
import { type SelectOption } from "../primitives";

/** The field beside the key: an option of the format, such as the service the app passes. */
interface KeychainField {
  option: "service" | "username" | "keyPrefix";
  label: string;
  description: string;
  placeholder: string;
  required: boolean;
}

/**
 * How the section names each layout and its field. `note` explains format-specific limits
 * before list and write actions.
 */
export const KEYCHAIN_FORMAT_UI: Record<
  KeychainFormat,
  { label: string; keyPlaceholder?: string; field: KeychainField; empty: string; note?: string }
> = {
  "expo-secure-store": {
    label: "Expo SecureStore",
    field: {
      option: "service",
      label: "Service",
      description: "SecureStore keychainService",
      placeholder: "app",
      required: false,
    },
    empty: "This app stored no SecureStore values.",
  },
  "generic-password": {
    label: "Generic password",
    field: {
      option: "service",
      label: "Service",
      description: "The item service",
      placeholder: "com.example.app",
      required: true,
    },
    empty: "This service has no items.",
  },
  "keychain-access": {
    label: "KeychainAccess",
    keyPlaceholder: "accessToken",
    field: {
      option: "service",
      label: "Service",
      description: "Defaults to the app’s bundle ID",
      placeholder: "Bundle ID",
      required: false,
    },
    empty: "This service has no items.",
    note: "Lists and changes local Keychain items only.",
  },
  "keychain-swift": {
    label: "KeychainSwift",
    keyPlaceholder: "accessToken",
    field: {
      option: "keyPrefix",
      label: "Key prefix",
      description: "KeychainSwift(keyPrefix:)",
      placeholder: "None",
      required: false,
    },
    empty: "No local KeychainSwift keys match this prefix.",
    note: "Set and Delete clear matching local accounts across services, including items from other libraries.",
  },
  "react-native-keychain": {
    label: "react-native-keychain",
    keyPlaceholder: "Service, such as the bundle ID",
    field: {
      option: "username",
      label: "Username",
      description: "Stored with each password",
      placeholder: "user@example.com",
      required: false,
    },
    empty: "This app has no generic-password services.",
    note: "Each key is a service. Set and Delete clear its local items in the matching access group, including items from other libraries.",
  },
};

export const KEYCHAIN_FORMAT_OPTIONS: SelectOption<KeychainFormat>[] = Object.entries(
  KEYCHAIN_FORMAT_UI,
).map(([value, { label }]) => ({ value: value as KeychainFormat, label }));

/** The required field's name, lowercase, when `options` leave it empty. */
export function missingKeychainField(options: KeychainOptions): string | null {
  const { field } = KEYCHAIN_FORMAT_UI[options.format ?? "expo-secure-store"];
  return field.option === "service" && field.required && !options.service ? "service" : null;
}

export type KeychainDraft =
  | { ok: true; values: Record<string, string> }
  | { ok: false; error: string };

/** One key and its value, or, with no key, a pasted JSON object of string keys and values. */
export function parseKeychainDraft(key: string, value: string): KeychainDraft {
  if (key.trim()) return { ok: true, values: { [key]: value } };
  let payload: unknown;
  try {
    payload = JSON.parse(value);
  } catch {
    payload = null;
  }
  const entries =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? Object.entries(payload)
      : [];
  if (entries.length === 0 || !entries.every(([, item]) => typeof item === "string")) {
    return { ok: false, error: "Enter a key, or paste a JSON object of keys and values." };
  }
  return { ok: true, values: Object.fromEntries(entries) as Record<string, string> };
}

/** @ref LLP 0033#hub-ui — show invisible characters while sending the original identifier. */
export function displayKeychainIdentifier(identifier: string): string {
  if (
    identifier === identifier.trim() &&
    !/ {2,}|[^\S ]|["\p{Cc}\p{Default_Ignorable_Code_Point}]/u.test(identifier)
  ) {
    return identifier;
  }
  return JSON.stringify(identifier).replace(
    /[\s\p{Cc}\p{Default_Ignorable_Code_Point}]/gu,
    (character) =>
      character
        .split("")
        .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
        .join(""),
  );
}

function keysLabel(keys: string[]): string {
  return keys.length === 1 ? displayKeychainIdentifier(keys[0]!) : `${keys.length} keys`;
}

/** What a write did, as one note and, for keys that failed, one error. */
export function describeKeychainWrite(
  kind: "set" | "delete",
  result: KeychainWriteResult,
  relaunched: boolean,
  appId: string,
): { note: string | null; error: string | null } {
  if (!result.applied) {
    return {
      note: null,
      error: "The app did not confirm the change. Verify it in the app before retrying.",
    };
  }
  const done = result.keys.filter(({ ok }) => ok);
  const failed = result.keys.filter(({ ok }) => !ok);
  const verb = kind === "set" ? "Set" : "Deleted";
  return {
    note:
      done.length > 0
        ? `${verb} ${keysLabel(done.map(({ key }) => key))} in ${appId}.${relaunched ? " The app restarted." : ""}`
        : null,
    error:
      failed.length > 0
        ? failed
            .map(({ key, message }) => `${displayKeychainIdentifier(key)}: ${message}`)
            .join("; ")
        : null,
  };
}

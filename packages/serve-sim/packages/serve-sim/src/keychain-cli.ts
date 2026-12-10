import { Option, type Command } from "commander";
import { readFileSync } from "fs";
import { z } from "zod";
import { resolveBootedDeviceAsync } from "./device";
import {
  deleteKeychainValues,
  KEYCHAIN_FORMATS,
  listKeychainKeys,
  setKeychainValues,
  type KeychainFormatName,
  type KeychainTarget,
  type KeychainWriteSummary,
} from "./keychain";
import { errorWithCauses } from "./runtime";
import { KEYCHAIN_ACCESSIBLE, type KeychainAccessible } from "./sim-keychain";

interface KeychainCliOptions {
  format: KeychainFormatName;
  service?: string;
  accessGroup?: string;
  accessible?: KeychainAccessible;
  username?: string;
  keyPrefix?: string;
  device?: string;
  json?: boolean;
}

type KeychainMutationOptions = KeychainCliOptions & { relaunch?: boolean; wait?: boolean };

const KeychainEntries = z.array(z.tuple([z.string(), z.string()]));

function fail(message: string): void {
  console.error(message);
  process.exitCode = 1;
}

async function targetOf(bundleId: string, opts: KeychainCliOptions): Promise<KeychainTarget> {
  const udid = await resolveBootedDeviceAsync(opts.device ?? "booted", { iosOnly: true });
  return {
    udid,
    bundleId,
    format: opts.format,
    options: {
      service: opts.service,
      username: opts.username,
      keyPrefix: opts.keyPrefix,
      accessGroup: opts.accessGroup,
      accessible: opts.accessible,
    },
  };
}

/** `key=value` arguments, then the file's pairs; a later key wins. */
export function parseKeychainEntries(
  pairs: string[],
  fileText: string | null,
): [key: string, value: string][] {
  const entries = new Map<string, string>();
  for (const [index, pair] of pairs.entries()) {
    const split = pair.indexOf("=");
    // The argument may be a bare secret, so the message names its position, not its text.
    if (split <= 0) throw new Error(`Expected key=value in entry ${index + 1}.`);
    entries.set(pair.slice(0, split), pair.slice(split + 1));
  }
  if (fileText !== null) {
    let payload: unknown = null;
    try {
      payload = JSON.parse(fileText);
    } catch {}
    // Validate entries instead of rebuilding a record: every own key, including __proto__,
    // names a credential and must survive validation.
    const fileEntries =
      payload !== null && typeof payload === "object" && !Array.isArray(payload)
        ? Object.entries(payload)
        : null;
    const parsed = KeychainEntries.safeParse(fileEntries);
    if (!parsed.success) {
      throw new Error("--from-file must hold a JSON object of string keys and values.");
    }
    for (const [key, value] of parsed.data) entries.set(key, value);
  }
  if (entries.size === 0) throw new Error("Pass key=value pairs or --from-file.");
  return [...entries];
}

function report(
  target: KeychainTarget,
  verb: "set" | "delete",
  summary: KeychainWriteSummary,
  json?: boolean,
) {
  if (json) {
    console.log(JSON.stringify({ udid: target.udid, bundleId: target.bundleId, ...summary }));
  } else if (!summary.applied) {
    console.log(
      `The running serve-sim session queued the change for ${target.bundleId}. Open the app within an hour and before the session ends.`,
    );
  } else {
    for (const { key, ok, message } of summary.keys) {
      (ok ? console.log : console.error)(`${verb} ${key}: ${message}`);
    }
  }
  if (summary.applied && summary.keys.some(({ ok }) => !ok)) {
    process.exitCode = 1;
  }
}

function printQueuedNotice(bundleId: string): void {
  console.error(
    `Waiting for ${bundleId} to open to apply the queued Keychain change… ` +
      "(Ctrl-C stops waiting and leaves it queued for up to 1 hour; pass --no-wait to return immediately.)",
  );
}

async function run(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    fail(errorWithCauses(error));
  }
}

function withTargetOptions(command: Command, deviceOpt: readonly [string, string]): Command {
  return command
    .addOption(
      new Option("--format <format>", "How the app stores its values")
        .choices(KEYCHAIN_FORMATS)
        .default("expo-secure-store"),
    )
    .option(
      "--service <name>",
      "expo-secure-store: its keychainService option (default app). generic-password: the item service. keychain-access: Keychain(service:) (default the bundle ID). react-native-keychain and keychain-swift take none",
    )
    .option("--key-prefix <prefix>", "keychain-swift: the app's KeychainSwift(keyPrefix:)")
    .option("--access-group <group>", "Keychain access group (default: the app's own)")
    .option(...deviceOpt)
    .option("-j, --json", "Print JSON");
}

export function registerKeychainCommands(
  program: Command,
  deviceOpt: readonly [string, string],
): void {
  const keychain = program
    .command("keychain")
    .description("Write, delete, and list keychain values inside an installed app");

  withTargetOptions(
    keychain
      .command("set")
      .description("Set values the app reads from its keychain, such as sign-in tokens")
      .argument("<bundle-id>")
      .argument(
        "[entries...]",
        "key=value pairs; other processes can see them, so prefer --from-file",
      )
      .option("--from-file <path>", "JSON object of string keys and values; - reads stdin")
      .addOption(
        new Option("--accessible <when>", "When the item is readable").choices(KEYCHAIN_ACCESSIBLE),
      )
      .option("--username <name>", "react-native-keychain: the username stored with each password")
      .option("--no-wait", "Return as soon as a closed-app write is queued")
      .option("--relaunch", "Restart the app and wait for the helper's answer"),
    deviceOpt,
  ).action(
    (bundleId: string, pairs: string[], opts: KeychainMutationOptions & { fromFile?: string }) =>
      run(async () => {
        const fileText =
          opts.fromFile === undefined
            ? null
            : readFileSync(opts.fromFile === "-" ? 0 : opts.fromFile, "utf8");
        const entries = parseKeychainEntries(pairs, fileText);
        const target = await targetOf(bundleId, opts);
        report(
          target,
          "set",
          await setKeychainValues(target, entries, {
            relaunch: opts.relaunch,
            waitForConfirmation: opts.wait !== false,
            onQueued: () => printQueuedNotice(bundleId),
          }),
          opts.json,
        );
      }),
  );

  withTargetOptions(
    keychain
      .command("delete")
      .description("Delete values from the app's keychain")
      .argument("<bundle-id>")
      .argument("<keys...>")
      .option("--no-wait", "Return as soon as a closed-app deletion is queued")
      .option("--relaunch", "Restart the app and wait for the helper's answer"),
    deviceOpt,
  ).action((bundleId: string, keys: string[], opts: KeychainMutationOptions) =>
    run(async () => {
      const target = await targetOf(bundleId, opts);
      report(
        target,
        "delete",
        await deleteKeychainValues(target, keys, {
          relaunch: opts.relaunch,
          waitForConfirmation: opts.wait !== false,
          onQueued: () => printQueuedNotice(bundleId),
        }),
        opts.json,
      );
    }),
  );

  withTargetOptions(
    keychain
      .command("list")
      .description("List the keys the app stored; values are never shown")
      .argument("<bundle-id>"),
    deviceOpt,
  ).action((bundleId: string, opts: KeychainCliOptions) =>
    run(async () => {
      const target = await targetOf(bundleId, opts);
      const keys = await listKeychainKeys(target);
      if (opts.json) console.log(JSON.stringify({ udid: target.udid, bundleId, keys }));
      else for (const key of keys) console.log(key);
    }),
  );
}

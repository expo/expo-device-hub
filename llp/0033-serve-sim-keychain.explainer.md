# LLP 0033: serve-sim keychain

**Type:** Explainer
**Status:** Active
**Systems:** ServeSim
**Author:** Gabe Debes
**Date:** 2026-10-27
**Revised:** 2026-12-11
**Related:** LLP 0007, LLP 0010

> File paths such as `src/…` are relative to `packages/serve-sim/packages/serve-sim`, unless the text gives a path from the repository root.

## Summary

serve-sim writes keychain items into a simulator app, so a preview can start signed in without app code that imports tokens. A user who seeds a token file must otherwise add code that copies it into SecureStore before the app's auth starts [observed: user feedback, 2026-10-27].

## Why the write runs inside the app

A keychain item belongs to an access group. An app reads only items in the groups its entitlements name, and items it writes go to its default group. `simctl keychain` adds certificates and resets the keychain; it does not add password items [observed: `xcrun simctl keychain` help, Xcode 26]. A process outside the app has none of the app's entitlements.

So the `keychain` capability loads `libSimKeychain.dylib` into each user app through the capability loader ([LLP 0007](0007-serve-sim-capability-loader.explainer.md)). Its `SecItem*` calls run with the app's own entitlements and default access group.

An app needs an `application-identifier` entitlement for any keychain access. Xcode embeds one in simulator builds. An app signed without it gets `errSecMissingEntitlement` (-34018) from its own calls too [observed: spike, iOS 26.5, 2026-10-27]. The launch fixture embeds one for this reason (`Sources/ServeSimLaunchFixture/Entitlements.plist`).

## The mailbox

The host and the app share the app's `tmp` folder, as the clipboard reader does ([LLP 0010](0010-serve-sim-clipboard.explainer.md)):

```
tmp/serve-sim-keychain/requests/<order>-<nonce>.json        host writes, one rename
tmp/serve-sim-keychain/responses/<nonce>.json               app writes, one rename
```

- The dylib polls `requests/` every 100 ms, as the clipboard reader polls its request file, and handles requests in name order on one serial queue. It claims a request by renaming it, and deletes it before it runs any operation, because a request can carry secrets.
- Each poll first creates the mailbox folders. An app that empties its tmp folder deletes the mailbox, and the next poll makes it again. An earlier version watched the folder; a watch that reopened on the delete event raced the deletion and was lost [observed: replay, 2026-10-27].
- A request the dylib cannot read, but whose nonce it can read, gets an answer with no results, so the host reports a version mismatch and not an app that quit.
- The host and helper open app-owned mailbox directories one component at a time. They publish through private files and use directory-relative operations, so a renamed directory cannot redirect cleanup into another folder. They open each message once, require a regular file, and read at most 1 MiB. A request can contain up to 256 operations [observed: `KeychainMailboxIO` in `Sources/SimNative/KeychainMailbox.swift`, `readRequest` and `answer` in `Sources/SimKeychain/sim-keychain.m`].
- The host serializes requests per app with a lock keyed by the canonical container path in `~/Library/Caches/serve-sim/keychain-locks`. Writers share it across state directories. Clearing app temp leaves the lock in place, and the OS releases it if the writer exits. While holding the lock, the host picks an order after every pending request, even if the clock goes back [observed: `keychainLockPath` in `src/sim-keychain.ts` and `publish` in `Sources/SimNative/KeychainMailbox.swift`].
- At its deadline the host withdraws an unanswered request unless the caller asked to queue it. A missing request can mean the app claimed it, so the host waits a few more seconds for confirmation. A new request prunes old regular files with mailbox protocol names. Answers hold attribute names and statuses. If a list would make the reply too large, the helper reports that list as an error and keeps the other operation statuses. `app.file.*` rejects the mailbox, and the preview's generic path filter rejects mailbox and Simulator Keychain database paths, including symlinks resolved by that filter [observed: `requestKeychainUnlocked` in `src/sim-keychain.ts`, `scan` in `Sources/SimNative/KeychainMailbox.swift`, `AppRelativePath` in `src/app-files.ts`, `leadsIntoProtectedLocation` in `src/host-paths.ts`].
- The basic operations are `set` (update, else add), `delete`, and `list`. Service, account, and access group identify an item. `generic` is written as an attribute and never matched, so an item stored with another `generic` value is updated rather than duplicated. A `set` may list items it `replaces`; the dylib refuses a replacement that could match the target before writing, comparing decoded account bytes and treating an omitted access group as overlapping any allowed group. It deletes replacements only after the set succeeds, and one it cannot delete fails the set [observed: `setItem` in `Sources/SimKeychain/sim-keychain.m`]. `list` returns service, account, account type, and access group. Values never leave the app through this channel.
- The helper uses `clear-set` to replace a credential whose username may have changed. It validates and scopes all mutations to one access group before deleting anything. A failed clear stops the target write [observed: `itemQueries`, `setItem`, and `deleteQueries` in `Sources/SimKeychain/sim-keychain.m`].
- Without an explicit access group, each update or delete query must match items in at most one of the app's entitled groups. If it matches several groups, supply `accessGroup` for the intended item. The target and its replacement queries must agree on a group before anything changes. A matching alias can determine the group of an unscoped insert. Missing aliases leave an unscoped insert in the app's default group. Listing can still cover every entitled group [observed: `scopeMutation` and `listItems` in `Sources/SimKeychain/sim-keychain.m`].
- `delete-aliases` checks every place a library reads one key before deleting any of them. If the aliases resolve to different access groups or one alias matches several groups, it asks the caller to select a group [observed: `deleteAliases` in `Sources/SimKeychain/sim-keychain.m`].
- Attribute bytes travel as base64 with `attributesAsData`, because libraries differ. expo-secure-store stores account and generic as data, and the keychain matches the type it stored.

## Running and closed apps

A request to a running app that loaded the dylib gets an answer at once. An app that is closed, or that started before the session armed the loader, does not answer. With `keepQueued`, the request stays in the mailbox, and the dylib applies it when the app next starts. Only a queued request lasts an hour. An immediate request expires after its reply window and grace period, even if the host exits while waiting. For a relaunch, expiry also includes the time allowed for the launch command. If the launch fails and the request cannot be withdrawn, the CLI asks the caller to check the result in the app. The helper acknowledges an expired request without applying its operations [observed: `requestKeychainUnlocked` in `src/sim-keychain.ts` and `answer` in `Sources/SimKeychain/sim-keychain.m`].

When the app is closed, the local CLI can queue Expo SecureStore sets and Generic password or KeychainAccess sets and deletes. SecureStore deletes and React Native Keychain sets and deletes require a reply because the next app launch could load a helper that does not support them. Open the app or use `--relaunch` for these commands. Controls require a reply for every write or delete [observed: `setKeychainValues` and `deleteKeychainValues` in `src/keychain.ts`, `run` in `Sources/SimKeychain/sim-keychain.m`].

The dylib loads on the app's main queue after launch. A read in `application(_:didFinishLaunchingWithOptions:)` can run before a queued write [observed: spike, iOS 26.5, 2026-10-27]. An Expo app read the queued value on its first JS mount, and a value written while it ran on its next `getItemAsync` [observed: SDK 58 Release build, iOS 26.5, 2026-10-27]. An app that caches its login state after the first read needs a relaunch to see a new value.

## Where the capability starts

The standalone CLI enables Keychain for user apps by default, including sessions started with `--require-token`. Both hosted Expo Simulator launchers use that flag. `--disable keychain` takes precedence over `--enable keychain` [observed: capability options in `src/index.ts`; [cold launcher](https://github.com/expo/eas-cli/blob/5ccd24d9f/packages/build-tools/src/steps/utils/deviceSessionHost.ts#L205-L215), [warm launcher](https://github.com/expo/eas-cli/blob/5f560f8fc/packages/simulator-launcher/src/utils/serveSim.ts#L21-L55)].

The mailbox assumes the local host user and app sharing it are trusted. Its nonce correlates responses. Anyone with a preview token can use Keychain Controls from the preview origin. Use HTTPS and WSS for remote previews. Hosted deployments should pass `--disable keychain` if they cannot trust all preview viewers or isolate the mailbox from other host users and processes. Turning off injection affects later app launches. A helper that is already loaded can still handle requests until the app exits [observed: `sim_keychain_init` in `Sources/SimKeychain/sim-keychain.m` and the loader lifecycle in LLP 0007].

Without a built dylib the capability declines, so the session still starts. A `com.apple.` bundle ID is refused at once because the loader never reaches a system app [observed: `runKeychainOperations` in `src/sim-keychain.ts`].

A host that mounts `simMiddleware`, such as the local Hub, uses the same session setup as the Clipboard reader. The middleware enables `keychain` by default on loopback-only or token-gated previews, checks it again at most every 30 s, and releases it on `dispose()` or at exit ([LLP 0010](0010-serve-sim-clipboard.explainer.md)). `keychain: false` removes local setup and preserves a live owner in another process. The Hub passes `--disable keychain` as `keychain: false`. Stream helpers use `"unmanaged"` to leave setup to its owner.

When another installation owns a working Keychain helper, middleware adds its PID to the owner list under the device lock and keeps the existing loader and helper. Either preview can exit first. If a reboot clears the loader, middleware verifies the selected loader exists before republishing the existing helper and saving the new owner. Resident enrollment still requires its pinned loader.

A managed middleware awaits its target device's keychain setup before each host action, so the first `/exec-ws` action needs no earlier preview or `/api` request. Setup failure refuses the action, including during the retry delay: actions keep the last setup error until a retry succeeds, while background preview polling keeps its existing backoff. `keychain: false` refuses all three host actions before calling the keychain service, even if shared device state says the capability is enabled; `"unmanaged"` leaves setup to its owning process [observed: `prepareKeychain` in `src/middleware.ts`, `runKeychainAction` in `src/host-actions.ts`].

While the server runs, the `capabilities.set` host action turns `keychain` off or on again for one device that the middleware opened ([LLP 0003](0003-serve-sim-http-api.spec.md#capability-actions)). The session keeps that choice through its 30 s checks until the server stops. Turning it off closes admission immediately: new keychain calls fail, `capabilities.list` reports the choice as off, and the preview config leaves out `keychain: true`, so the Hub hides the Keychain section. The change waits for admitted keychain calls to settle and setup removal to finish before it acknowledges completion or sends its config-change notification. Another device can proceed while it waits [observed: `runOperation` and `setEnabled` in `src/capabilities/runtime/session.ts`, `createCapabilityController` in `src/capability-session.ts`; `runKeychainAction` in `src/host-actions.ts`].

Disabling does not revoke requests already published in the mailbox, including queued CLI writes. An app that already loaded the dylib keeps it until it exits and may consume those requests while this server rejects new calls; they retain their original expiry. A server started with `keychain: false` does not turn it on [observed: `requestKeychainUnlocked` in `src/sim-keychain.ts`, `drain` in `Sources/SimKeychain/sim-keychain.m`].

Off does not remove a setup that another running serve-sim process owns, such as a terminal session on the same simulator. That process would set it up again at its next check, and the two would undo each other's changes. Its own clients can still use keychain there [observed: `configureCapability` in `src/capabilities/runtime/manager.ts`].

## Formats, the CLI, and host actions

`serve-sim keychain set|delete|list` (`src/keychain-cli.ts`) maps string keys and values to attributes in `src/keychain.ts`. JSON credential input in the CLI and controls validates own entries without discarding object-property names, so keys such as `__proto__` survive and every non-string value is refused before publication. Controls retain the object-shaped action catalog, apply key/value/count limits to every entry, and identify invalid credentials by name [observed: `parseKeychainEntries` in `src/keychain-cli.ts`, `KeychainValues` in `src/host-actions.ts`]:

- `expo-secure-store` (default) writes service `<keychainService>:no-auth`, with account and generic as the key's bytes, and `whenUnlocked`, as SecureStore does. Like SecureStore's `setItemAsync`, a successful `set` then removes the `:auth` and legacy items, so `getItemAsync` cannot return an older copy. `delete` removes all three services SecureStore reads.
- `generic-password` uses string accounts in a given service. Its list includes only string accounts, matching the items that its write and delete commands target. For a matching item from a helper that omits the account type, listing asks the user to reopen the app with an up-to-date helper.
- `react-native-keychain` follows `RNKeychainManager.m` (v10): one credential per service, with the key as the service, the username as a string account, the password as data, and `afterFirstUnlock`. Like `setGenericPassword`, `set` first deletes the non-synchronizable items in the service; the native `clear-set` operation takes the service queries in `clears`. When a service clear finds one access group, the replacement uses that group unless the caller specifies a group. The native `delete-service` operation clears those same items. Older helpers refuse both operations before touching credentials. The `list` command returns the services of matching generic-password items. Internet credentials are not written.
- `keychain-access` follows KeychainAccess's `Keychain.swift` (v4.2.2): the key as a string account in the given service, or in the bundle ID's service as `Keychain()` uses, with `afterFirstUnlock`. Serve-sim lists and changes non-synchronizable string accounts only. The app can still read an existing synchronized item.

The CLI selects a single booted iOS Simulator. When several booted iOS Simulators match, pass `-d` with the intended device's UUID [observed: `targetOf` in `src/keychain-cli.ts`].

`--relaunch` holds the device launch lock while stopping the app, publishing the request, and restarting the app with its recorded arguments. For a Simulator enrolled in resident egress, it verifies the boot identity before stopping the app, before publishing, and before either restart attempt. It releases the lock before waiting for the helper's answer. If publishing fails after the app stops, serve-sim attempts to restart it and reports the publication failure. It reports both errors if restarting also fails. An app that cached a read in an early native launch callback needs another restart after acknowledgement. If the app does not claim the request, serve-sim withdraws it and the command fails. A lost answer after the app claimed the request leaves the result uncertain. Verify the result in the app before retrying [observed: `runKeychainOperations` and `requestKeychainUnlocked` in `src/sim-keychain.ts`]. Deleting a key that does not exist succeeds.

The `keychain.set`, `keychain.delete`, and `keychain.list` host actions run the same functions in the server process, so values never reach a child process's arguments ([LLP 0003](0003-serve-sim-http-api.spec.md#keychain-actions)).

## Hub client

`@expo/hub-client` sets `capabilities.keychain` when serve-sim's preview config has `keychain: true` and the client has controls connection settings for the device. `listKeychainKeys`, `setKeychainValues`, and `deleteKeychainValues` take an explicit app ID and return promises, so a write keeps its result while a relaunch moves the foreground to SpringBoard and back. They default to Expo SecureStore. Pass `format` to choose Generic password, KeychainAccess, or React Native Keychain. Generic password requires a `service` option. With KeychainAccess, `service` defaults to the app’s bundle ID. In React Native Keychain, each key names a service, and `setKeychainValues` accepts a `username` for that batch. The client waits up to 120 s, or 300 s with a relaunch. Device setup and lock contention can take longer. A write whose reply is lost through a timeout or a dropped connection asks the caller to verify the outcome in the app [observed: `ios-keychain.ts`, `useIosDevice.ts`]. Android clients report the capability as off.

Controls require the helper to acknowledge writes and deletes. Open the app or request a relaunch. A failed action with no helper reply rejects. The client accepts `applied: false` from earlier preview builds as an unconfirmed result. The client refuses Keychain actions whose full JSON message exceeds the standalone server's 4 MiB WebSocket limit, including UTF-8, escaping, and the request ID [observed: `control-socket.ts`, `exec-ws.ts`].

## Hub UI

The inspector's Keychain section, `KeychainSection` in `@expo/hub-components`, appears when `capabilities.keychain` is set. The Format selector defaults to Expo SecureStore. The Service field takes the app's `keychainService` or the service of a generic password item. When the format requires a service, enter it before listing or setting keys. KeychainAccess shows the app’s bundle ID as the default service and explains the local-item scope. For React Native Keychain, the Username field applies only to Set and each key names a service. The list shows the keys for the current app and format, filtered by service where applicable. Labels quote and escape ambiguous whitespace, quotes and invisible characters. Requests keep the original text. Service, Username and Key are single-line fields. Multiline pastes and drops are refused because the browser can change the identifier. Enter a single-line identifier to restore the affected actions. Apply a draft service with List keys or Enter before deleting from it. Set also refreshes the list for the service it used. Set and Set and relaunch accept one value or a JSON object of keys and values. A whitespace-only Key field uses JSON input. Enter a whitespace-only account as a key in that object. The home screen counts as no app. If an earlier preview returns an unconfirmed result or the connection loses the reply, the section asks the user to verify the change in the app before retrying.

The inspector waits for a fresh app report after the foreground feed clears or disconnects. The draft stays with its app across a relaunch and clears when another user app comes to the foreground. A completed write refreshes only the form that started it. While the device reconnects, the mounted section keeps its pending write and result, and restores the controls only when the live client reports access again [observed: `KeychainSection.tsx`, `InspectorSections.tsx`, `keychainInput.ts`].

## Not there yet

- No Android support: serve-emu has no equivalent of the in-app write.
- Items protected by biometrics (`kSecAttrAccessControl`) are not written.
- Local queued requests can outlive the CLI that submitted them. The helper claims and removes them on its next launch. Older regular mailbox files are pruned on the next host request. Expiry bounds when an operation can take effect. File removal also needs a helper or host cleanup pass.

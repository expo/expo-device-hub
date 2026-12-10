# Keychain reference

`npx @expo/serve-sim keychain` writes, deletes, and lists values in an installed app's keychain on
the simulator. The write runs inside the app, so it uses the app's own keychain access group. Use it
to start an app signed in without adding code that imports tokens.

## CLI surface

```sh
npx @expo/serve-sim keychain set    <bundle-id> [key=value...] [--from-file <path|->] [--relaunch] [--no-wait]
npx @expo/serve-sim keychain delete <bundle-id> <key...> [--relaunch] [--no-wait]
npx @expo/serve-sim keychain list   <bundle-id>
```

Shared options: `--format <format>` (default `expo-secure-store`; see [Formats](#formats)),
`--service <name>`, `--access-group <group>`, `-d <udid|name>`, `-j/--json`.
`set` also takes `--accessible <when>` and, for `react-native-keychain`, `--username <name>`.
`keychain-swift` takes `--key-prefix <prefix>` for its `keyPrefix`.

- `--from-file` reads a JSON object of string keys and values; `-` reads stdin. Prefer it to
  `key=value` arguments, which other processes can see.
- `list` prints keys only. Values never leave the app.
- If a write or delete matches in multiple access groups, pass `--access-group` with the group the app uses for that item.
- The command selects the iOS Simulator automatically when exactly one is booted. Pass `-d <udid>` if multiple booted iOS Simulators match.
- With `--json`, an answered `set` or `delete` prints
  `{udid, bundleId, applied: true, keys: [{key, status, ok, message}]}`. A write accepted into
  the running session's queue prints `{udid, bundleId, applied: false}` with `--no-wait`.
  By default the command prints a status line on `stderr` and waits (for up to an hour while the
  session stays open) until the helper answers. Ending the CLI wait leaves an accepted request with
  the serving session until it applies, expires, or the session ends.

## When the app reads the value

- **Running app:** the change applies at once. The next `SecureStore.getItemAsync` returns it. An
  app that cached its sign-in state does not notice; pass `--relaunch`.
- **Closed app:** the running session can queue Expo SecureStore sets and Generic password or
  KeychainAccess sets and deletes in memory for up to an hour. Open the app before the session
  ends; serve-sim syncs and applies queued writes within a bounded startup window before
  `UIApplication` finishes initializing so launch reads see them on first launch (if serve-sim
  cannot publish in time, the queued write fails rather than applying late; code
  running before `UIApplicationMain`, such as `+load`, can still read earlier). Disabling
  Keychain or stopping the owner discards pending writes. For other operations, or if there is no
  running queue owner, open the app or use `--relaunch` and wait for a reply.
- **Missing reply before a claim:** serve-sim withdraws the request before retrying or reporting
  the failure.
- **`--relaunch`:** restarts the app and waits for the helper to acknowledge the change. Code
  running before `UIApplicationMain` (such as `+load`) can still read before the write and cache
  the result, needing another restart after acknowledgement. If publishing fails after the app
  stops, serve-sim attempts to restart it and reports the failure. A relaunch withdraws an
  unclaimed request on timeout.
- **Missing reply after a claim:** the CLI exits with an error, and the change may have already
  applied. Verify the result in the app before retrying. `serve-sim keychain list` shows only keys
  or services.
- An app that was already open when the serve-sim session started does not answer until it restarts.

## Formats

| Format                  | Maps a key to                                                                                  | Options                                                     |
| ----------------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `expo-secure-store`     | Generic password, service `<keychainService>:no-auth`, account and generic = key bytes as data | `--service` = SecureStore `keychainService` (default `app`) |
| `generic-password`      | Generic password, given service, account = key as a string                                     | `--service` required                                        |
| `keychain-access`       | Generic password, service = `--service` or the bundle ID, account = key as a string            | `--service` = `Keychain(service:)` (default the bundle ID)  |
| `keychain-swift`        | Generic password, no service, account = `keyPrefix` + key as a string                          | `--key-prefix` (default none); no `--service`               |
| `react-native-keychain` | Generic password, service = key, account = username as a string, data = password               | `--username` (default empty); no `--service`                |

For KeychainAccess, serve-sim lists and changes local string accounts in the selected service.
An existing item created with `.synchronizable(true)` stays in iCloud and the app may still read it.

`delete` with `expo-secure-store` checks all three places SecureStore reads (`:no-auth`, `:auth`,
and the legacy service) before deleting any alias. If the aliases match across multiple access
groups, specify which group to use. `set` writes `:no-auth` and then removes the other two, as
SecureStore's own `setItemAsync` does.

`react-native-keychain` keeps one credential per service, as `setGenericPassword({ service })` does:
`set` clears the non-synchronizable items in the service before writing, and `delete` clears those same items. Its default
service is the app's bundle ID, so pass that as the key for an app that calls
`getGenericPassword()` without a service. `list` prints the generic-password services of matching non-synchronizable items. Internet credentials (`setInternetCredentials`) are
not supported.

`keychain-swift` matches the prefixed account across services, as KeychainSwift does. Set and
Delete clear matching local items within one access group, including items from other libraries.
If matches span groups, use `--access-group` to select one. List shows nonempty keys from
service-less string accounts with the selected prefix. Set accepts string values.

## Errors

- `the app has no keychain entitlement…` (-34018): the app has no `application-identifier`
  entitlement, or the access group is not one of its own. Xcode and EAS simulator builds have the
  entitlement.
- `Keychain access is unavailable…`: no serve-sim session runs for this simulator, it was started
  with `--disable keychain`, the `capabilities.set` host action turned keychain off, or this
  serve-sim install has no built keychain libraries (`dist/simkc/libSimKeychain.dylib` and `dist/simkc/libSimKeychainStartup.dylib`).

Not supported: biometric-protected items, Android.

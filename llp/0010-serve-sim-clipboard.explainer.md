# LLP 0010: serve-sim clipboard

**Type:** Explainer
**Status:** Draft
**Systems:** ServeSim
**Author:** Gabe Debes
**Date:** 2026-10-06
**Revised:** 2026-10-19; 2026-11-10 (internal Clipboard module and shared session policy); 2026-11-11 (complete Clipboard helper isolation); 2026-12-16 (the serve-sim session release removes the reader)
**Related:** LLP 0003, LLP 0007

> File paths such as `src/…` are relative to `packages/serve-sim/packages/serve-sim`, unless the text gives a path from the repository root.

## Summary

The Clipboard implementation lives in `src/capabilities/clipboard/`, exposed through
its `index.ts`. The entry point exports the definition/session factory, read/write,
Copy/Paste and shortcut APIs, with their existing errors and types. Implementation
files import sibling leaves directly; there are no old root forwarding files.
The host action dispatcher imports only the pasteboard and copy leaves for
input validation, writes and error handling. Its read action loads the reader
on demand so loading unrelated actions does not pull in foreground-app lookup
[observed: `src/host-actions.ts`].
The generic `src/capabilities/runtime/session.ts` owns setup, retry and disposal
policy. `clipboard/session.ts` supplies host operations and registers exit cleanup
only after setup ownership is acquired. Importing the module or constructing an
unused session does not register capabilities, build native assets or install
process handlers [observed: those modules and `src/__tests__/clipboard-module.test.ts`].

`clipboard/pasteboard.ts` owns native artifact lookup and coalesced builds. It uses
the shared asset anchor to preserve source, ESM/CJS and compiled paths, including
`SERVE_SIM_SIMPB_DIR` precedence. `Sources/SimPasteboard`, `Sources/SimPasteboardReader`
and `dist/simpb` stay in place. Input turns, held-key ownership and HID dispatch
remain in `src/device-session.ts`; HTTP, WebSocket and UI adapters stay with the
host [confirmed: Gabe Debes, 2026-11-10; observed: those modules and
`src/__tests__/capability-assets.test.ts`].

serve-sim moves text between the browser clipboard and the simulator pasteboard. This document explains how serve-sim reads and writes the simulator pasteboard, including on headless workers, how the preview's Paste and Copy use it, how a framed preview asks its page for clipboard access, and why it works that way.

A first implementation was rolled back because it did not work as planned on the VM. This design is the second attempt, and it is kept as simple as possible [confirmed: Gabe Debes, 2026-09-30].

## Reading and writing the simulator pasteboard

`POST /api/pasteboard` reads the simulator pasteboard as text. `PUT /api/pasteboard` with `{"text": "…"}` writes it. [LLP 0003](0003-serve-sim-http-api.spec.md#pasteboard) lists the route.

- **Reads use `simctl pbpaste`.** This needs no code inside the simulator [observed: `src/capabilities/clipboard/pasteboard.ts`].
- **Writes use a small tool that runs inside the simulator,** `Sources/SimPasteboard`, started with `simctl spawn` and `--write`. Unlike `simctl pbcopy`, it works without a GUI login session, which headless workers such as EAS do not have [observed: `Sources/SimPasteboard/sim-pasteboard.m`]. The same tool can also report the pasteboard change count and read text. Its `--snapshot` mode prints an item snapshot for the E2E tests only [observed: `src/__tests__/pasteboard-tool.e2e.test.ts`, `src/__tests__/pasteboard-copy.e2e.test.ts`].
- **One lock per simulator** serializes writes, so two writes cannot interleave. A plain read does not take the lock [observed: `withSimPasteboardLock` and `readPasteboardViaSimctl` in `src/capabilities/clipboard/pasteboard.ts`].
- **Text is limited to 4 MiB** in both directions. Larger text returns a JSON 413 [observed: `src/middleware.ts`, and the read limit in `readPasteboardText` in `src/capabilities/clipboard/pasteboard.ts`]. A `PUT` body can be up to 8 MiB, because JSON escaping can double the text. The route answers a larger body with the same JSON 413 [observed: `src/middleware.ts`]. The standalone server refuses a body over 8 MiB before the route runs, with the plain-text 413 that it sends for every route [observed: `servePreview` in `src/runtime.ts`].

### `simctl pbpaste` can lag a write

On a freshly booted Simulator, `simctl pbpaste` can return empty text right after a write, while apps in the Simulator already read the new text. The write is not lost. On an owned iPhone 17 Simulator with iOS 27.0 (Xcode 27.1 build, erased before each boot), `pbpaste` right after a write returned empty text in 5 of 42 pairs in the first 25 s after boot. In 1 of the 5, it was still empty 1.5 s later. In all 5, a read through `ServeSimPasteboard.app` right after `pbpaste` returned the new text. Every stale result was empty, not the previous text. A read through the app right after the write, before any `pbpaste`, returned the new text in 12 of 12 pairs [observed: owned iPhone 17 Simulator, iOS 27.0, 2026-10-19; probe scripts]. The cause is not known.

serve-sim reads do not wait for `pbpaste` to catch up [confirmed: Gabe Debes, 2026-10-19]. The E2E tests that write and then read through `pbpaste` wait until `pbpaste` returns the written text. Before that wait, the endpoint E2E file got empty text at least once in 4 of 9 runs on a freshly erased Simulator [observed: `waitForHostPasteboard` in `src/__tests__/pasteboard-sim.ts`; owned iPhone 17 Simulator, iOS 27.0, 2026-10-19]. Without a GUI login, `pbpaste` fails and reads use the app reader, so the wait ends at once on headless workers.

## Who may use the pasteboard API

The pasteboard holds user data, so the route needs the preview token and a browser Origin. The Origin must be the preview's own origin (the request's `Host`) or an origin that the CORS policy allows: loopback or a `--cors-origin`. A request without an Origin is refused, because browsers send one on every `POST` and `PUT` [observed: `isAllowedOrigin` in `src/middleware-utils.ts`].

The same-Host rule lets a hosted preview use its own clipboard without an extra flag [confirmed: Gabe Debes, 2026-09-27]. A client that is not a browser can set any `Host` and `Origin`, so for that client the token is the real boundary.

Responses carry `Cache-Control: no-store`, so a proxy does not keep clipboard text [observed: `src/middleware.ts`].

[Paste](#paste) does not use this route. It uses the device's input socket, which LLP 0003 calls the HID socket. So the socket's rules apply ([LLP 0003](0003-serve-sim-http-api.spec.md#websockets)). With `--require-token`, the socket needs the token. A page that holds the token can paste from any origin. Without `--require-token`, the socket checks neither the token nor the `Origin`. It checks only the `Host` ([Allowed hosts](0003-serve-sim-http-api.spec.md#allowed-hosts)). `--allow-any-host-when-insecure` turns that check off [observed: `assertUpgradeAccess` in `src/session-auth.ts`, `upgradeHostAllowed` in `src/middleware.ts`]. So without `--require-token`, a page that can open the socket can paste text. That page can already send keys and taps. The socket sends no pasteboard text back [observed: the `0x12` case and every `ws.send` in `src/device-session.ts`].

[Copy](#copy) uses this route, with `?copy=1`. So the rules at the start of this section apply to Copy too. On the input socket, Copy sends only an input barrier. The reply holds a request ID and a result, and no text [observed: `copySimClipboardAfterInput` in `src/client/utils/sim-clipboard.ts` and its caller in `src/client/client.tsx`, the `0x11` case in `src/device-session.ts`].

## Clipboard host actions

The action catalog also exposes `clipboard.read`, `clipboard.write`,
`clipboard.copy`, and `clipboard.paste` through `/exec-ws`, using that socket's
token and Origin policy. Read and Copy return JSON `{text, cleanupWarning?}` in
`stdout`, preserving whitespace and JSON-looking text. Write and Paste return
`{ok: true, cleanupWarning?}`; failures put the reason and any cleanup warning
in `stderr` with a nonzero exit code [observed: `src/host-actions.ts`].

Read and Write reuse the pasteboard helpers above. Copy and Paste start an input
session when needed, so a browser viewer is not required. Both wait for capture
readiness and acquire their shared input turn before the pasteboard lock. Paste
with no text uses the existing simulator clipboard; empty text writes an empty
string before the chord. A stopped session or discarded queued Paste fails
without claiming success [observed: `getDeviceSession`, `copyPasteboard`, and
`pastePasteboard` in `src/device-session.ts`].

When Copy or Paste creates the session before a viewer, it uses the owning
middleware's configured stream settings, passed through the exec handler to the
host action. A later viewer reuses that session with the configured transport
and encoder settings. These settings come from the middleware, not action
parameters [observed: `src/middleware.ts`, `src/socket/server-control.ts`,
`src/host-actions.ts`, `getDeviceSession` in `src/device-session.ts`].

The host actions accept one simulator UUID, normalized to uppercase so sessions
and locks share the same key. The text limit remains 4 MiB of UTF-8; the exec
socket's separate 4 MiB message limit includes the JSON envelope and escaping
[observed: `src/host-actions.ts`, `src/socket/server-control.ts`].

## Reading when `simctl pbpaste` fails

When `simctl pbpaste` fails, the read asks the foreground app instead [observed: `readPasteboardOnce` in `src/capabilities/clipboard/reader.ts`]. This path is meant for headless workers, which have no GUI login session:

1. **Find the app.** Ask the live foreground tracker, then the accessibility bridge, then SpringBoard's visibility history for the current boot. Every step skips helper processes such as a ViewService [observed: `frontmostAppOf` in `src/foreground-tracker.ts`]. The tracker and the history both forget an app when SpringBoard moves it to the background [observed: `visibilityAfterLogLine` in `src/foreground-tracker.ts`]. On a cold launch, SpringBoard can log the app's visibility with pid -1, before the process exists, and not repeat it; both then take the pid from SpringBoard's next "Bootstrap success!" line for that app [observed: `visibilityAfterLogLine`; CI diagnostics, iOS 27.0, 2026-10-17]. Until that pid arrives, the tracker and history discard the previous visible app. Pending and cancelled launches also supersede the tracker's initial AX lookup, so a late answer cannot restore an old app [observed: `visibilityAfterLogLine`, `ForegroundTracker.consume`, `src/__tests__/foreground-tracker.test.ts`]. On the Home screen, the read uses the app that serve-sim launched [observed: `pasteboardTarget` in `src/capabilities/clipboard/reader.ts`]. Apps opened outside serve-sim are supported too [confirmed: Gabe Debes, 2026-09-27].
2. **Grant pasteboard access** with `simctl privacy`, because a denied read and an empty pasteboard both return an empty string [observed: `src/capabilities/clipboard/reader.ts`]. The grant runs after the `clipboard` capability check and before the request to the reader. A read that fails after the grant also leaves it. serve-sim never undoes the grant [observed: `readViaInjectedReader` in `src/capabilities/clipboard/reader.ts`]. [The pasteboard grant stays](#the-pasteboard-grant-stays) explains what it changes.
3. **Ask the reader.** serve-sim writes a request with a fresh nonce into the app's `tmp` directory. The reader dylib, `Sources/SimPasteboardReader`, polls for it every 50 ms, reads `UIPasteboard` on the app's main queue, and publishes the nonce and the text with one atomic rename. A request that timed out can still be answered late; the nonce keeps that stale answer from being taken for the new one [observed: `src/capabilities/clipboard/reader.ts`, `Sources/SimPasteboardReader/sim-pasteboard-reader.m`].
4. **Wait up to 3 s** for the answer, then fail with HTTP 503 and a message that says what to do next [observed: `PasteboardUnavailableError` in `src/middleware.ts`]. The limit allows for slow app starts: the fixture app answered its first request 0.6 to 0.7 s after launch on iOS 26.5, and 2.2 to 2.4 s after launch on iOS 27.0 [observed: local Simulators, 2026-10-17].

Apps load the reader through the capability loader ([LLP 0007](0007-serve-sim-capability-loader.explainer.md)) as the `clipboard` capability. It is on by default and loads in every app [observed: `clipboardCapability` in `src/capabilities/clipboard/definition.ts`].

### The pasteboard grant stays

The grant in step 2 runs only on this fallback path. It is stored in the simulator's privacy (TCC) database. It stays after the read, and after a shutdown and a boot. It replaces a Deny that `simctl privacy revoke` stored. A Deny that a user set in Settings or in the paste prompt was not tested. While the grant stays, the app reads the pasteboard without the "Allow Paste" prompt [observed: TCC database and screenshots, iOS 26.4 simulator, Xcode 26.4, 2026-10-12 and 2026-10-13]. The help for `simctl privacy` warns: "Normally applications must have valid Info.plist usage description keys and follow the API guidelines to request access to services. Using this command to bypass those requirements can mask bugs." [observed: `xcrun simctl help privacy`, Xcode 26.4]

To return the app to the prompt, run `xcrun simctl privacy <udid> reset pasteboard <bundle-id>`. The reset deleted the app's row in the privacy database [observed: TCC database, iOS 26.4 simulator, 2026-10-12]. The help for `simctl privacy` does not list `pasteboard`, but `grant`, `revoke`, and `reset` accepted it [observed: Xcode 26.4]. Do not use `revoke`. It stores a Deny, and pasteboard reads in the app then get empty text with no prompt [observed: a request to the reader in Safari with no grant before it, iOS 26.4 simulator, 2026-10-12]. The next serve-sim read that asks the reader grants access again. So a reset, or a revoke, lasts only until that read [observed: `readViaInjectedReader` in `src/capabilities/clipboard/reader.ts`].

`--disable clipboard`, or `clipboard: false` for `simMiddleware`, prevents the grant. With this setting, serve-sim does not add the `clipboard` capability record, and the preview removes it from a device that it opens. The read then stops at the capability check, before the grant [observed: `readViaInjectedReader` in `src/capabilities/clipboard/reader.ts`, `isCapabilityEnabled` in `src/capabilities/runtime/manager.ts`, `capabilitiesToApply` in `src/capabilities/runtime/registry.ts`, `createClipboardSession` in `src/capabilities/clipboard/session.ts`].

### Set up at session start, re-checked every 30 s

serve-sim enables the `clipboard` capability when a session starts and when the preview opens or starts a device, including a device that the grid boots later. A reboot clears the launchd environment, so a device that was just booted is set up again, after any setup that was still running [observed: `src/capabilities/clipboard/session.ts`, `src/middleware.ts`].

The preview starts the setup but does not wait for it before it answers a page or state request. After a setup succeeds, page, state, and config requests check again that it is still in place, at most once every 30 s per device. This check is the repair for a reboot that the middleware did not see, because a reboot clears the launchd environment. The check runs two `simctl spawn` processes, so it is not repeated on every state poll [observed: `RECHECK_MS` in `src/capabilities/runtime/session.ts`]. After a failed setup, the next try waits 5 s, and the wait doubles after each failure, up to 5 minutes. A reboot tries again at once [observed: `src/capabilities/runtime/session.ts`, `src/middleware.ts`].

Which process sets up the reader depends on how serve-sim runs. Stream helpers never do, because they can outlive the session that owns the capability loader ([LLP 0007](0007-serve-sim-capability-loader.explainer.md#lifecycle)) [observed: `src/index.ts`, `src/middleware.ts`]:

- **`serve-sim`:** the session process, at start and from its preview. At shutdown, the preview's `dispose({ releaseClipboard: false })` only waits for a setup that has already reached the device lock. A setup that has not reached it stops. The session release then removes the reader together with the loader. It empties the capability config before its `launchctl` cleanup, so a failed cleanup leaves no reader for a new app to load ([LLP 0011](0011-serve-sim-session-startup.explainer.md#failure-and-teardown)) [observed: `src/index.ts` `disposeSessionResources`; `src/middleware.ts` `dispose`; `src/capabilities/runtime/session.ts` `initialize` and `dispose`].
- **`serve-sim --no-preview`:** the session process, at start. Its stream helpers neither set up nor remove the reader, so a device that a helper's grid starts or reboots has no reader.
- **`serve-sim --detach`:** no process. The detached helper only streams, so it has no app-reader fallback. Reads through `simctl pbpaste` still work.
- **`simMiddleware` in another server:** the process that mounts it, when it opens or starts a device. That process releases the setup with `dispose()`, or when it exits. The first setup registers a process `exit` listener, which releases every device that this process still owns. The middleware does not listen for signals, because the host owns them [observed: `releaseOnExit` in `src/capabilities/clipboard/session.ts`]. The Hub mounts the middleware in its own process and has no clipboard code: its `SIGINT` and `SIGTERM` handlers end with `process.exit`, which runs the listener [observed: `packages/expo-device-hub/src/server/cli.ts`]. The listener waits at most 5 s for a device lock that another process holds [observed: `EXIT_LOCK_TIMEOUT_MS` in `src/capabilities/clipboard/session.ts`]. Not released: a host killed by a signal that it does not handle, such as the Hub on `SIGHUP`, or by `SIGKILL`. Also not released: a device whose lock an update in this process still holds at exit. Examples are a setup that is still running, and an `/exec-ws` action such as `app.launch`, `app.file.upload` or `capture.reboot` [observed: `withLaunchStateLock` in `src/capabilities/runtime/manager.ts` and `src/app-files.ts`, `withStateLockSync` in `src/state-lock.ts`]. Its loader can stay until the simulator reboots or serve-sim sets it up again. After an exit during a first setup, at most the loader stays inserted, and its config does not list the reader yet. The next setup on that device takes the loader over [observed: `publishLaunchState` and `armInsert` in `src/capabilities/runtime/manager.ts`]. A standalone `serve-sim` clears it when it starts [observed: `disarmStaleCapabilityLoader` in `src/capabilities/runtime/manager.ts`, `ensureBooted` in `src/index.ts`].

`--disable clipboard`, or `clipboard: false` for `simMiddleware`, skips the setup for every device that the session selects [confirmed: Gabe Debes, 2026-09-29]. With this setting, the preview also removes a reader that is already on a device that it opens, and republishes the capability loader config without it [observed: `createClipboardSession` in `src/capabilities/clipboard/session.ts`]. `clipboard: "unmanaged"` neither sets up nor removes the reader; the stream helpers use it [observed: `src/index.ts`, `src/middleware.ts`]. serve-sim supports one serve-sim process per simulator, so the setup keeps no multi-owner state [confirmed: Gabe Debes, 2026-10-04].

### Reads never restart apps

A read only asks a reader that is already loaded. It never arms the loader and never restarts an app [confirmed: Gabe Debes, 2026-10-04].

The cost: an app that started before the capability loader was armed has no reader until it restarts. An app that already has the loader picks up the reader when its config changes ([LLP 0007](0007-serve-sim-capability-loader.explainer.md#arriving-late) explains both). Its read fails with "Could not read this app's clipboard. Restart the app and retry." On the Home screen with no app to ask, the message is "Open the app you copied from and retry." [observed: `src/capabilities/clipboard/reader.ts`]

An earlier version armed the reader during a read and could restart the app. It was removed for this rule [confirmed: Gabe Debes, 2026-10-04].

A read can still change the app's privacy state and the screen. The grant in step 2 changes the privacy state, and that change stays ([The pasteboard grant stays](#the-pasteboard-grant-stays)). iOS can also show a banner when the reader reads. After serve-sim's write tool, `serve-sim-pasteboard`, wrote the text, a request to the reader in Safari showed "Safari pasted from serve-sim-pasteboard" [observed: screenshot, iOS 26.4 simulator, 2026-10-12]. The help for `simctl privacy` says that some permission changes terminate a running app [observed: `xcrun simctl help privacy`, Xcode 26.4]. On iOS 26.4, the grant did not restart a running Safari [observed: Safari PID before and after `simctl privacy`, iOS 26.4 simulator, 2026-10-12]. Other runtimes were not tested.

## Paste

Cmd+V or Ctrl+V over the preview, and Paste from Device in the toolbar's Clipboard menu, send the browser's text to the simulator [observed: `src/client/client.tsx`, `src/client/hooks/use-clipboard-toast.tsx`].

- The browser sends the text on the device's input socket, in order with key events. Keys typed after a Paste wait for its reply, so the Paste lands between the keys typed before and after it [observed: `src/client/utils/ordered-keyboard-input.ts`].
- Paste creates a barrier in the input queue that all viewers share. Older admitted input runs before the barrier, and later input cannot overtake it; ordinary input otherwise keeps round-robin scheduling across viewers. In its turn, Paste takes the pasteboard lock, writes the text, and sends Command+V [observed: `src/capabilities/clipboard/paste.ts`, `src/device-session.ts`]. Other input waits during the write, usually a fraction of a second. A Paste without text takes the same lock, so it cannot paste text that another viewer is writing [confirmed: Gabe Debes, 2026-10-09].
- An interactive Paste waits at most one second for another process's pasteboard lock, then reports "Simulator clipboard is busy. Try again." without writing or sending Command+V. The queue then continues with the other viewers' input. A viewer that disconnects while the lock is pending gets no write or chord if the lock becomes available. This limit bounds lock contention; an acquired native write still has its separate 30 s timeout [observed: `INPUT_PASTEBOARD_LOCK_TIMEOUT_MS` in `src/capabilities/clipboard/pasteboard.ts`, `src/capabilities/clipboard/paste.ts`, `src/device-session.ts`].
- Before the chord, the server lifts every held Control, Shift, and Option key, also one that the pasting viewer holds, and presses it again afterwards. A held Command key stays down and serves the chord. A held V is lifted and stays up after a good paste, so no second "v" is typed [observed: `src/capabilities/clipboard/shortcut.ts`, `sendPasteShortcut` and `sendCommandShortcut` in `src/device-session.ts`].
- When the browser blocks clipboard reads, a multiline field lets the user paste the text by hand. The field takes focus when it opens. Its hint names ⌘V or Ctrl+V for a mouse or trackpad, and long-press for touch [observed: `PasteField` in `src/client/components/app-toasts.tsx`].
- An older helper does not set `inputPaste` in its state. The preview then sends Cmd+V to it as plain keys, which paste the simulator clipboard, and hides Paste from Device [observed: `src/state.ts`, `src/client/client.tsx`].

Decisions [confirmed: Gabe Debes]:

- **The latest Paste action wins.** A newer Paste cancels an older one that is still waiting for the browser clipboard (2026-09-27).
- **Cmd+V without browser text pastes the simulator clipboard.** When the browser clipboard has no plain text, for example an image, the Command+V goes to the simulator (2026-09-29).
- **A failed Paste keeps the new text** on the simulator pasteboard. Restoring the old content would cost another read and write (2026-09-29).
- **A stuck Command key is a separate warning.** If Command cannot be released after V was, the text may already be pasted, so Paste reports success and shows a key warning (2026-09-29).

### Cold shortcut registration

The initial clipboard implementation deferred cold shortcut initialization because text still reached the device pasteboard; users could use the device's Paste menu even if Command+V did not insert it into the field [confirmed: Gabe Debes, 2026-10-15]. With Hardware Keyboard OFF, BackBoard could route the first Command+V to SpringBoard while Safari's field stayed empty [observed: released serve-sim 0.9.0, owned iPhone 17 Simulator, iOS 26.4, Xcode 26.4, 2026-10-15; local native BackBoard logs].

The injected clipboard reader publishes the app's key commands, including Paste, as the software keyboard opens, when the app becomes active, and once when the reader loads into an active app. It temporarily allows `_shouldUpdateSerializableKeyCommandsForResponder:` while calling `_immediatelyUpdateSerializableKeyCommands`, then restores the original method before returning. The refresh runs on the main thread, rejects re-entry, and leaves unknown signatures and app overrides alone, logging that guard failure once per app process. It does not toggle Hardware Keyboard or add a per-action wait [observed: `Sources/SimPasteboardReader/sim-pasteboard-reader.m`].

This preparation uses the existing default-on `clipboard` capability. Apps launched before serve-sim installed its capability loader must be restarted by the user to load it. Apps launched with `--disable clipboard` do not load this preparation. Those cases retain the initial limitation. Disabling the capability does not unload a reader already loaded into a running app; its observers remain until that process exits. serve-sim does not restart an app to prepare shortcuts. The host's HID dispatch, modifier ownership, and keyboard setting are unchanged [observed: `src/capabilities/clipboard/reader.ts`, `src/capabilities/clipboard/session.ts`, `src/device-session.ts`; [LLP 0007](0007-serve-sim-capability-loader.explainer.md#arriving-late)].

On the tested iOS 26.4 and 27.0 runtimes, the first delivered HID key can hide the software keyboard while Hardware Keyboard remains OFF. The same hide occurred with the unmodified reader on an ordinary `a` key on both runtimes. Reader preparation alone left it visible in the iOS 27.0 idle control. This fix does not change that existing input behavior [observed: owned iPhone 17 Simulators, iOS 26.4 and 27.0, 2026-10-15; old-reader raw-key and new-reader idle/Paste controls].

The Paste reply acknowledges the pasteboard write and HID dispatch, not insertion by the focused app. The write happens before the shortcut, so text can reach the simulator pasteboard while a lost shortcut leaves the field unchanged. The native app-paste test enables the clipboard capability, sets Hardware Keyboard OFF before launching a plain UIKit text view, sends one Paste with no preceding shortcut, checks the field's exact Unicode editing-change event rather than accepting the reply alone, and repeats after an app relaunch without another keyboard toggle. Only the initial launch requires software-keyboard visibility: an earlier HID key can leave it hidden across app relaunches, while each launch must still become active and insert its exact first Paste [observed: `src/capabilities/clipboard/paste.ts`, Paste reply in `src/device-session.ts`, `src/__tests__/sim-clipboard.e2e.test.ts`].

### Paste soon after an app read

On iOS 27, a Command+V sent soon after the app read clipboard text that another app wrote can be lost. A Paste is such a read, and so is a read through the injected reader. The field does not change, but Paste still reports success. On an owned iPhone 17 Simulator with iOS 27.0, a Paste 0 s or 1 s after a reader read was lost in 4 of 4 cases, and of two Pastes sent back to back, the second was lost. A Paste about 2.5 s after the read was lost in 4 of 4 runs of the clipboard host-action test, and a Paste 4 s after it landed in 3 of 3 runs [observed: owned iPhone 17 Simulator, iOS 27.0, Xcode 26.4 build, 2026-10-19; probe e2e runs]. The app's scene stays active through the read and the Paste, so the reader does not register Paste again [observed: fixture selection marker unchanged, 2 of 2 runs].

The cause is not known. serve-sim does not wait: a wait in the shared input queue would delay other viewers' touches, and a read during the write could still lose the Paste. The clipboard host-action test waits 4 s after each read and each Paste instead [observed: `src/__tests__/host-actions-clipboard.e2e.test.ts`].

## Copy

Toolbar Copy reads the text that the simulator app copies and puts it on the browser clipboard.

1. The browser waits until the server has acknowledged all of its earlier input, then calls `POST /api/pasteboard?copy=1` [observed: `src/client/utils/sim-clipboard.ts`, `src/socket/client-input-barriers.ts`].
2. The server waits for capture start, as for all simulator input, because capture start sets up the HID target [observed: `copyPasteboard` in `src/device-session.ts`].
3. Copy creates a barrier in the device's input queue, as Paste does. In its turn, the server takes the pasteboard lock, checks and replaces the helper app if needed, notes the change count, presses Command+C, and waits up to 5 s for the count to change. Then it reads the text. The shared filesystem lock holds through helper installation and the read, so another server cannot uninstall the helper during a Copy. Copy waits at most one second to acquire that lock; contention returns HTTP 409 with "Simulator clipboard is busy. Try again." and releases its input turn [observed: `copyPasteboard` in `src/device-session.ts`, `src/capabilities/clipboard/copy.ts`, `src/middleware.ts`]. Paste uses the same order, input turn first and lock second, so a Copy and a Paste cannot wait on each other, and neither runs ahead of older admitted input [confirmed: Gabe Debes, 2026-10-09].
4. The browser writes the text to its own clipboard. An empty result clears it. If the browser refuses the write, a manual Copy button offers the text and copies it through a text selection. The fallback focuses its hidden textarea before selecting the text: Chromium can accept `execCommand("copy")` while leaving the old clipboard intact if a toolbar button still owns focus [observed: hosted EAS artifact QA, 2026-10-13; `src/client/hooks/use-clipboard-toast.tsx`, `copyTextViaSelection` in `src/client/utils/share-link.ts`].

A 504 is a normal result: the app did not change the pasteboard, for example because nothing was selected. The server does not log it as an error [observed: `src/middleware.ts`].

If the server cannot release a key that the Command+C chord pressed, the response carries a `cleanupWarning`, also with a 504 or other error. The browser shows it beside the result [observed: `copyPasteboard` in `src/device-session.ts`, `src/middleware.ts`, `src/client/hooks/use-clipboard-toast.tsx`].

A helper that does not set `inputCopy` in its state acknowledges the input barrier without a request ID, so Copy would wait until it times out. The preview hides Copy for that helper [observed: `src/state.ts`, `src/client/client.tsx`].

Copy reads the text through `ServeSimPasteboard.app`, the pasteboard tool installed as an app, because a read needs an installed app identity that `simctl privacy` can grant [observed: `Sources/SimPasteboard/build.sh`]. serve-sim checks for the app before each Copy, because erasing the simulator removes it [observed: `src/capabilities/clipboard/copy.ts`]. If the installed executable differs from the one that serve-sim ships, Copy uninstalls the app and then installs it [observed: `installedPasteboardAppTool` in `src/capabilities/clipboard/copy.ts`]. An install over the older app is not enough: when both executables had the same size and modification time, the old executable stayed [observed: iOS 26.4 and 27.0 simulators, 2026-10-13].

The app stays installed and granted after Copy. `--disable clipboard` and `clipboard: false` do not stop Copy, so they do not prevent this install or grant [observed: the Copy branch of the pasteboard route in `src/middleware.ts`]. The app displays as "Clipboard Helper", with a white clipboard and orange transfer arrow on a dark background. The full name fits on the iPhone 17 Pro Home screen [observed: local iOS 26.4 simulator, 2026-10-14; `Sources/SimPasteboard/Info.plist` and `Icons/`]. A tap on the icon or `simctl launch` starts the tool with no arguments. A build of the tool that wrote when it had no arguments cleared the text after a tap and after `simctl launch` [observed: iOS 26.4 simulator, 2026-10-13]. So the tool writes the pasteboard only when it gets `--write`. With no arguments, it prints its usage and exits without a write [observed: `Sources/SimPasteboard/sim-pasteboard.m`, `src/__tests__/pasteboard-tool.e2e.test.ts`]. To remove the app, run `xcrun simctl uninstall <udid> com.expo.serve-sim-pasteboard`. The next Copy installs and grants it again [observed: `installedPasteboardAppTool` in `src/capabilities/clipboard/copy.ts`].

Decisions [confirmed: Gabe Debes]:

- **Wait for a change, fail on timeout.** A fixed delay can return old text from an app that handles Command+C slowly (2026-09-27).
- **Hold the input queue through the read,** so that input from another viewer cannot change the pasteboard before the read. A slow read can delay other input (2026-09-27).
- **The first change wins.** If another simulator process writes the pasteboard during the wait, Copy returns that text. A quiet period after the first change was rejected (2026-09-27).
- **Copy never writes the pasteboard to detect a change.** A marker write made same-text Copy work, but it could overwrite a newer value from an app. So copying text that equals the current clipboard can time out when the app does not write again (2026-09-29).

## Framed previews

A page that embeds the preview in an iframe, such as the EAS simulator page, controls the frame's clipboard permissions. When a browser clipboard read fails in a frame whose policy lacks `clipboard-read`, or in a browser that has no policy API to check it, the preview asks the embedding page with `postMessage({type: "serve-sim:permission-request", permission: "clipboard-read"})` [observed: `src/client/utils/frame-permission.ts`]. A page that grants it adds `clipboard-read` to the iframe's `allow` attribute and reloads the frame [observed: the embedding test page in `src/__tests__/framed-keyboard-focus.e2e.test.ts`]. The page side is expo/universe#31463.

The embedding page must:

- **Accept requests only from its own preview iframe** (`event.source === iframe.contentWindow`). The request carries no data, so the preview posts it to any origin [observed: `requestFramePermission` in `src/client/utils/frame-permission.ts`, the embedding test page in `src/__tests__/framed-keyboard-focus.e2e.test.ts`].
- **Ignore requests that it has already answered.** The preview posts again on every failed Paste while the frame policy lacks `clipboard-read`, and on every failed Paste in a browser without a policy API [observed: `src/client/hooks/use-clipboard-toast.tsx`, `src/client/utils/frame-permission.ts`].
- **Reload the frame in the same tab.** The preview gets no reply message. It finds the grant on a later load in the same tab, through a `sessionStorage` marker that it set when it asked, and through the frame policy. A load in another tab does not have the marker [observed: `src/client/utils/frame-permission.ts`].

In the preview:

- The preview asks only when the browser has a `readText` function, so a browser without it does not reload for nothing [observed: `shouldAskFrameForClipboardRead` in `src/client/utils/frame-permission.ts`].
- After the reload, the preview says "Clipboard allowed. Paste again" only if the frame policy now allows `clipboard-read`, the browser itself does not deny `clipboard-read`, and no Paste started in the meantime. A frame grant cannot lift a denial that the browser has recorded for the page [observed: `src/client/utils/frame-permission.ts`, `src/client/hooks/use-clipboard-toast.tsx`].
- A browser without a policy API cannot show whether the page granted the permission. On the first load after a request, the preview removes the marker and says only "Paste again", after the same browser and Paste checks [observed: `takeFramePermissionGrant` in `src/client/utils/frame-permission.ts`, `src/client/hooks/use-clipboard-toast.tsx`]. That load can also come after a page that did not grant, for example when the user reloads the tab.
- The manual paste field stays available when the page or the browser denies the read.

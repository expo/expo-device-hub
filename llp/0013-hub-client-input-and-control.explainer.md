# LLP 0013: HubClient input and control sockets

**Type:** Explainer
**Status:** Draft
**Systems:** HubClient, HubComponents, Hub, ServeSim, ServeEmu
**Author:** Gabe Debes
**Date:** 2026-10-06
**Revised:** 2026-10-21 (input addressed to a display; the input notice shares the screen status layer; Claude Code, directed by Krystof Woldrich), 2026-10-29 (orientation; recording lock), 2026-11-02 (hub-client principle recorded, confirmed by Krystof Woldrich; Claude Code, directed by Krystof Woldrich), 2026-11-03 (dashboard orientation; hub-client is platform and UI agnostic, wording confirmed by Krystof Woldrich; the iPhone Duo's clockwise Rotate and its 3D view, from #248; Claude Code, directed by Krystof Woldrich), 2026-11-09 (single-device sessions keep the left sidebar and show no device lifecycle controls; Claude Code, directed by Krystof Woldrich), 2026-11-09 (observed ordinary-device pose, Codex directed by Gabe Debes), 2026-11-10 (an unknown observed pose keeps the legacy orientation controls; Claude Code, directed by Gabe Debes), 2026-11-11 (a recording that follows folds leaves fold commands free; Claude Code, directed by Krystof Woldrich), 2026-11-17 (the dashboard keeps the Orientation row and locks it; Claude Code, directed by Krystof Woldrich), 2026-11-18 (optional screenshot image controls; Codex directed by Gabe Debes), 2026-11-27 (iOS permission controls, readback, recovery and ordered Android requests), 2026-12-16 (opt-in screen-only connections, Codex)
**Related:** LLP 0000, LLP 0003, LLP 0004

## Summary

`@expo/hub-client` has its own copies of serve-sim's browser input socket and exec-ws control client. It does not import serve-sim's client code, so a fix there does not reach the Hub or the Expo website by itself [observed: `input-socket.ts` and `control-socket.ts` import nothing outside `@expo/hub-client`; LLP 0000 [constraint 2](0000-expo-device-hub.explainer.md#constraints-you-must-not-simplify-away)].

This document explains how the iOS client sends input and shares its control channel, and which serve-sim client rule each part copies. The routes and their authentication are in [LLP 0003](0003-serve-sim-http-api.spec.md#websockets).

> **Provenance.** This draft was written from the code. `[observed]` claims give their source. `[confirmed]` claims name a human and a date. File paths are relative to `packages/@expo/hub-client/src`. serve-sim paths are relative to `packages/serve-sim/packages/serve-sim/src`.

## Direction

HubClient must handle input and control sockets the same way as the serve-sim browser client [confirmed] (Gabe Debes, 2026-10-01). When serve-sim's client changes a rule here, change HubClient the same way, or record here why HubClient is different.

## Input admission

An open input socket is not yet admitted. A helper that advertises `inputAdmission: true` in `/api` sends the `0x83` frame after it admits the socket. The client sends input, and flushes queued input, only after that frame [observed: `createInputSocket` in `input-socket.ts`; `WS_MSG_INPUT_ADMITTED` in `input-protocol.ts`].

- An older helper has no admission frame, so the client treats an open socket as admitted. It waits 1 s before it clears a refusal notice, so that an immediate `1013` refusal can arrive first.
- Queued input has a size limit and drops expired messages [observed: `ws-send-queue.ts`]. Rotation intent resolves only when the admitted socket sends it; the cursor advances after successful delivery, so refused or expired rotations do not change the next requested pose [observed: `input-socket.ts`, `ws-send-queue.ts`, and `rotation-cursor.ts`].
- A `1013` close with `WS_REASON_INPUT_UNAVAILABLE` means that all input slots are in use. The client reconnects, and reports the refusal only after 13 s. That is longer than the server's heartbeat timeout plus one reconnect, so a slot that a lost socket holds becomes free first.
- A `1013` close with another reason means that input was lost (for example, a full input queue). The client reports it at once.

serve-sim's client uses the same rules and numbers, with one difference [observed: `socket/client-input.ts`]. It also counts a screen config frame as admission on a helper that sends `0x83`. HubClient does not, so a config frame cannot admit input before the helper does. serve-sim's helper sends `0x83` before its first config frame, so with that helper both clients admit at the same frame [observed: `attachHidSocket` in `device-session.ts`].

## iOS input adapter

The iOS adapter uses the admission socket [observed: `createInputSocket` call in `useIosDevice.ts`]:

- After admission, every Hub client disconnects the Simulator's hardware keyboard so that iOS shows its software keyboard and browser-layout printable characters use the software-character path. This preserves the current Hub default; serve-sim's standalone browser client leaves the selected mode alone [observed: `onAdmitted` in `useIosDevice.ts`; serve-sim `client/client.tsx`].
- The setting is shared across viewers. An admission or a manual setting changes it for everyone. By default, settings polls reconcile `hardwareKeyboardConnected` with the backend every 5 s. A read that overlaps admission, disconnect, or manual toggle cannot undo that newer intent. A read started before initialization finishes can briefly report the prior mode; the next poll corrects it [observed: `hardwareKeyboardIntentRef` and the settings refresh in `useIosDevice.ts`].
- Admission sends its hardware-keyboard-off setup frame directly before flushing queued controls. The helper serializes the setting change with subsequent input and gives the guest keyboard a three-second visibility window before a software-character attempt. The helper uses a bounded read-only keyboard probe rather than a full UI snapshot, and a setup revision prevents a new transition from accepting an older probe result. A stalled visibility read cannot hold the shared input queue past that window or schedule late typing; while its single read remains pending, input retains HID fallback. Failed setup sends close the connection and retain fresh pending input for retry [observed: `admit` in `input-socket.ts`; `onAdmitted` in `useIosDevice.ts`; tag `0x0e` in serve-sim `device-session.ts`].
- A refusal notice clears when a socket is admitted. A config update for the same helper does not clear it. A replaced helper (new `pid` or exec token) gets a new input socket, which clears a client-limit notice and starts a new refusal grace.
- A lost-input notice expires 5 s after the refusal, also when a socket is admitted sooner or the helper is replaced, because neither brings back lost commands. Selecting another device clears it at once, before that device's config arrives, and so does a new input URL. A restarting helper that briefly reports no config does not [observed: `lostInputTimerRef` in `useIosDevice.ts`]. serve-sim shows it as a toast with the default duration, and dismisses it early only when its input URL changes [observed: `client/client.tsx`, `client/components/app-toasts.tsx`].
- Fresh input waits through initial discovery and temporary null configs for the same helper. The hook transfers unsent messages without resetting their 1.5 s age or 32-message bound; a requested device, server, token, or known helper identity change discards them [observed: `pendingInputRef` in `useIosDevice.ts`; `takePending` in `input-socket.ts`].
- When the helper is replaced at the same URL (new `pid` or exec token), queued input is dropped. Input belongs to the helper that was running when the user acted [confirmed] (Gabe Debes, 2026-10-07).
- After a disconnect, the adapter waits for the reconnect (1.5 s). If exec-ws has not delivered a config by then, it runs HTTP discovery to recover rotated credentials.

## Control channel pool

`createControlSocket` owns one exec-ws connection for one client identity (URL and token), never for the whole module [observed: `control-socket.ts`].

- HubClient queues requests at a client-side limit of 8 in flight, matching serve-sim's server limit (`MAX_ACTIONS_IN_FLIGHT_PER_SOCKET` in `socket/server-control.ts`). The serve-sim browser client does not impose this queue [observed: `control-socket.ts`; `socket/client-control.ts`].
- A sent request keeps its server slot after caller timeout or abort, until the server replies or the connection fails. If all 8 slots belong to abandoned requests, queued and new requests fail immediately with "too many actions in flight on this connection". Health probes still run, subscriptions stay connected, and a late server reply makes its slot usable again. Writes are never replayed [observed: `sendRequests` and `inFlight` in `control-socket.ts`].
- HubClient adds a health probe every 5 s; a probe without a reply in 5 s closes the connection. serve-sim's browser client has no health probe. Both clients stop a connection attempt after 5 s [observed: `control-socket.ts`; `socket/client-control.ts`].
- Each subscription retries by itself after the server ends it. One ended subscription does not close the others.

serve-sim's client uses the same 5 s connect timeout and 2 s stream retry [observed: `socket/client-control.ts`].

## Shared iOS control channel

Settings, host actions, logs, events, activity metrics and config updates share one control channel [observed: `useIosDevice.ts`].

- The channel is keyed on the middleware's exec-ws URL and token, not on the device config. A helper can report a `null` config while it restarts, and the config subscription must stay open for its replacement.
- The channel retries after 1.5 s. When the config subscription ends, HTTP discovery also runs 1.5 s later, to recover rotated credentials [observed: config subscription effect in `useIosDevice.ts`].
- Settings polls pause while the channel is down and read again once it authenticates [observed: `onConnectionChange` in `control-socket.ts`]. A read in flight when the channel drops is rejected, never replayed. An ended stream or a subscription change does not interrupt settings.
- The metrics subscription drives `activityStatus`: `loading` on subscribe, `ready` on stream metadata or a sample, and `error` when the stream ends or the channel drops.

## Screen-only connections

`DeviceConnectionOptions.screenOnly` defaults to false. A consumer that renders
only the device screen can turn it on without replacing its video peer or input
socket. The option controls requests at the provider. Selecting fewer values with
`useDeviceScreenClient` only limits which changes render the consumer [observed:
`DeviceClientProvider.tsx`, `useDeviceScreenClient.ts`, `useIosDevice.ts`,
`useAndroidDevice.ts` and `__tests__/screen-only.test.tsx`].

Both adapters stop reading the foreground app, activity metrics, device
settings and encoder settings. Camera, location and app permissions are
unavailable. Activity and settings report `idle`. Turning the option off starts
fresh reads. Replies to old settings reads cannot populate the new state.
On iOS, discovery tracks its own failures for the connection. Opening the
inspector leaves discovery running. Settings and activity report a current
failure, or start at `loading` if the helper has recovered. The new metrics
subscription leaves attached logs and events on their original subscriptions
[observed: `useDeviceSettingsReadStatus.ts`,
`useActivityStatus.ts`, `useIosDevice.ts`, `__tests__/screen-only.test.tsx`
and `__tests__/activity-status.test.tsx`].

Closing the iOS inspector removes unsent settings polls from the shared
control channel, even while it is waiting for authentication. It leaves
writes and the config subscription in place [observed: `exec-ws.ts`,
`useIosDevice.ts` and `__tests__/device-settings-read-status.test.tsx`].
It also cancels the foreground app lookup before the next host action.
Viewers share completed bundle details only, so closing one inspector cannot
cancel another viewer's lookup or prevent a retry [observed: `ios-app-details.ts`,
`useIosDevice.ts` and `__tests__/screen-only.test.tsx`].

Device settings keep their pending writes across inspector toggles. A fresh
read skips keys whose writes are still pending or overlapped the read [observed:
`useIosDevice.ts`, `useAndroidDevice.ts` and
`__tests__/device-settings-read-status.test.tsx`].
Location writes and Android camera updates also stay pending until they settle.
iOS keeps the last confirmed fix for the same simulator because serve-sim has no
location read [observed: `useDeviceLocation.ts`, `useAndroidCamera.ts`,
`useIosDevice.ts` and `__tests__/screen-only.test.tsx`].

Closing the inspector cancels encoder reads and lets a pending write finish for
the same device. On reopen, even the first snapshot locks edits until the fresh
read settles or the pending write supplies the result. Delayed edits from an
earlier inspector cannot cancel that read or overwrite its result. A successful
Android encoder change still restarts WebRTC and waits for fresh video. Reading the
settings leaves the peer alone [observed:
`useStreamSettingsResource.ts`, `useAndroidDevice.ts`,
`__tests__/webrtc-stream-restart.test.tsx` and `__tests__/screen-only.test.tsx`].

iOS keeps the config subscription on the shared control channel so a replacement
helper can still take over. Input admission still sends the keyboard setup frame.
Both adapters skip the device list except when iOS lacks a DeviceKit identifier
and a positive hinge report. In that case the name can be the only way to
identify a Duo. iOS looks it up even on a screen-only start and keeps it across
helper restarts for the same device and credentials. Both panel streams stay
attached across inspector toggles
[observed: `useIosDevice.ts` and `__tests__/ios-hinge.test.tsx`].
Android keeps the device metadata, fold and stream source reads for orientation,
recording locks, fold shortcuts and the [playback watchdog](0012-hub-client-webrtc-recovery.explainer.md#playback-watchdog)
[observed: `useAndroidDevice.ts`, `useAndroidFold.ts` and
`useDeviceKeyboard.ts`].

## Keyboard input

HubClient sends `key` for every single-character printable keydown without Control, Meta, or Alt, in addition to its physical HID usage. Shifted non-space characters retain `shifted: true`; releases, shortcuts, navigation keys, and dead keys keep physical HID semantics [observed: `iosMessageForKeyboardInput` in `keyboard.ts`; `DeviceScreen.tsx`].

The updated serve-sim helper uses the software-keyboard character path for shifted characters or when the character does not match that physical US key, while matching unshifted US characters stay on the fast HID path. This requires the Simulator hardware keyboard to be off and the device to have no hinge-angle support. Hardware-keyboard-on, hinge-capable devices, older helpers, and rejected software-keyboard characters retain HID fallback; characters absent from the Simulator keyboard remain a limitation [observed: tag `0x06` in `device-session.ts`; `US_KEYBOARD_MAP` in `text-to-keys.ts`].

This extends serve-sim's browser client, which supplies character metadata only for shifted characters. HubClient also supplies unshifted metadata so a German-layout `KeyY` can type `z` instead of the physical US `y` [observed: `keyboard.ts`; serve-sim `client/client.tsx`].

## Input ownership

Input callbacks belong to a committed connection scope and its known helper, rather than the complete config object. Stream settings and ICE metadata do not retire them. Initial discovery binds the early queue without replacing that owner; temporary null discovery retains the known helper and original queue age. A requested device, server, enabled state, token, or known helper identity change retires the callbacks, even when the same values later return [observed: `inputOwner` and `ownsInput` in `useIosDevice.ts`; `inputIdentity` in `useAndroidDevice.ts`].

Local surface blur releases physical keys only while all active pointers are captured. It keeps captured gestures and paced phone-keyboard input, so `KeyboardCapture` can restore focus to its hidden input without ending a swipe. If capture failed, local blur or leaving the surface cancels the unfinished gesture because outside releases cannot reach the surface. Unexpected capture loss and pointer cancellation also abandon unfinished input [observed: `onBlur` in `DeviceScreen.tsx`; `onFocusOut` in `KeyboardCapture.tsx`].

Window blur, a hidden tab, page hide, unmount, or a real input-owner change cancels abandoned input [observed: `listenForInputCancellation`, `cancelBrowserInput`, and the adapters' `cancelInput`]:

- Buffered wheel frames and paced key batches stop before adapter queues are cleared. Held keys/touches are released only through their original owner.
- Unsent keys and scrolls are discarded from both the socket queue and any pre-discovery queue; they must not type or scroll later after the browser has left the interaction.
- Converting a single touch to a two-finger gesture releases the admitted single touch without retaining its unsent prefix as a completed tap (`TouchSample.cancelled`). It also cancels pending single-touch movement and releases at the last forwarded single-touch point, while starting the pinch at the current two-finger positions.
- Completed gesture `begin`/`end` pairs remain queued as completed actions, in their original order and with the original 1.5 s expiry. Incomplete gestures are removed before a synthetic release can turn them into completed taps.

Touch, multi-touch, and scroll samples addressed to one of `DeviceClient.displays` follow the same owner, queues, and cancellation. The helper routes input to the display that native readback reports, so a gesture that begins on another display is dropped through its end, and so is a scroll on another display. [LLP 0004](0004-serve-sim-hinge-controls.explainer.md#3d-preview-in-the-hub) describes the display contract [observed: `dropsDisplayInput` and `sendScroll` in `useIosDevice.ts`].

This differs from serve-sim's window-blur handler, which cancels paced keyboard work and releases held physical keys while retaining unsent socket messages. HubClient's full queue cancellation applies to the global abandonment events above, not to focus transfers within the page [observed: `client/client.tsx`'s `blur` handler and `utils/ws-send-queue.ts` in ServeSim; `cancelInput` in HubClient].

## Input feedback

`@expo/hub-client` is platform and UI agnostic. It provides base primitives: state, commands, media attachment, and input mapping. Consumers decide how to show loading, errors, and other states [confirmed] (Krystof Woldrich, 2026-11-02). So HubClient exposes `error` and `inputError`; product notices and their styling belong to consumers, not hub-client components. `DeviceScreenClient` includes `inputError`, and the Hub renders its non-interactive input notice with design tokens, without hiding live media. `hub-components`' `PhoneFrame` draws it through `DeviceScreenStatus`, over the flat screen and the 3D stage; a stream error takes its place, because input needs a stream [observed: `useDeviceScreenClient.ts`, `PhoneFrame.tsx`, `DeviceScreenStatus.tsx`]. Other consumers choose their own presentation. The loading state follows the same rule ([LLP 0015](0015-hub-screen-loading.explainer.md#where-each-part-lives)).

An Android input-only outage does not demote healthy WebRTC playback to an error. A failed peer still recovers and can reach an error after its reconnect grace [observed: `useAndroidDevice.ts` and its mounted restart tests].

## Clipboard

The iOS client pastes text into the device and copies text from it with the serve-sim clipboard protocol (LLP 0010). HubClient moves only text. It does not read or write the browser clipboard; the page that calls `pasteText` and `copyText` does that [observed: `ordered-keyboard-input.ts`, `ios-clipboard.ts`].

- The client uses Paste only when the helper sets `inputPaste: true` in `/api`, and Copy only when it sets `inputCopy: true`. An older helper does not answer the `0x12` paste request, or a `0x11` barrier with a request ID [observed: `capabilities.clipboard` in `useIosDevice.ts`; serve-sim `src/state.ts`]. An action that the helper does not offer fails as not available before the client looks at the input socket, so it never reports a disconnect [observed: `pasteText`, `copyText` in `useIosDevice.ts`].
- Paste sends `0x12` with a request ID and the text on the input socket. Keys typed after it wait for the `0x92` reply with the same request ID, so the text lands between the keys typed before and after it. Touches do not wait. serve-sim's client does the same [observed: `createOrderedKeyboardInput`; serve-sim `client/utils/ordered-keyboard-input.ts`].
- Copy waits in the same queue. It sends a `0x11` barrier with a request ID, and after the `0x91` reply it calls `POST /api/pasteboard?copy=1`. Keys typed during Copy wait for it, so they cannot change the selection before the server presses Command+C [observed: `readAfterInput`, `copySimulatorText`].
- The Copy route accepts only a bearer token and a browser Origin, not the session cookie. So the client sends the exec token from `/api` as a bearer, preserving it even when an optional session token differs [observed: serve-sim `src/middleware.ts`].
- The client sends `0x12` and `0x11` only on an admitted socket, and never sends them again on a new socket. A disconnect, a device change or a replaced helper fails every request that has no reply, and drops the keys that wait behind it. Each dispatched clipboard request has a 150 s client deadline, as in serve-sim, including the Copy read after its barrier. This leaves room for first-use helper installation and native command deadlines; a shorter client deadline can report failure before a server action still completes. Expiry releases queued input and aborts a Copy read; late replies and results are ignored, and nothing is replayed. This bounds the client wait, not the server operation, which may still finish.
- The ordered queue belongs to the current input owner across discovery gaps. Transport cleanup cancels uncertain clipboard work and keys waiting behind it; when no clipboard request is pending, ordinary paced typing keeps main's existing discovery/reconnect queue [observed: `keyboard` in `useIosDevice.ts`, `cancelRequests` in `ordered-keyboard-input.ts`].
- serve-sim closes an input socket that sends a frame larger than 4 MiB, so the client refuses a larger Paste before it sends it.
- When focus loss cancels input, key presses that wait behind a Paste or Copy are dropped. Key releases stay, because their keys can already be down on the device.
- `clipboardPending`, `clipboardError` and `clipboardWarning` show the latest action only. An older action that ends later does not change them, but its own call still resolves or rejects. `clipboardAction` retains the latest action kind after completion so a batched action still labels its warning correctly. `clipboardActionId` changes each time an action starts, so the page sees a new Paste also while an older Paste keeps `clipboardPending` at `paste`.
- HubClient shows no clipboard result. `DeviceScreen` ignores the rejection of its Command+V paste. The host page must show `clipboardError` and `clipboardWarning`, or pass `DeviceScreen` a `pasteText` that reports its own result [observed: `DeviceScreen.tsx`; `DeviceClient` in `types.ts`].
- A disconnect or a replaced helper for the same device ends an action that has no reply with `clipboardError`, so a Paste that the device maybe did not get never looks like a success. serve-sim's client also rejects such a request as disconnected [observed: `clipboardIdentity` in `useIosDevice.ts`; serve-sim `client/utils/ordered-keyboard-input.ts`]. A change of device, server or token clears the clipboard fields instead, because the result belongs to the previous device.
- A key that serve-sim could not release after a good Paste or Copy is a warning in `clipboardWarning`, not an error, because the text already moved. This copies serve-sim's rule in LLP 0010. A failed Copy can also carry the warning (`cleanupWarning` in serve-sim's 413, 503, 504 or 500 reply), and the client then sets both `clipboardError` and `clipboardWarning`. serve-sim's failed Paste reply has no warning today; the client keeps one if it comes [observed: `ClipboardActionError` in `device-clipboard.ts`, `ios-clipboard.ts`, `ordered-keyboard-input.ts`].
- A failed Copy shows serve-sim's `error` text. The client has fixed texts only for a reply without one [observed: `COPY_FAILURES` in `ios-clipboard.ts`].
- `DeviceScreen` handles Command+V and Control+V when `capabilities.clipboard.paste` is set. It does not send the V key, so the browser fires a `paste` event. Its text needs no clipboard permission, and `DeviceScreen` pastes it. When the event has no text, or no `paste` event comes before the V key goes up, `DeviceScreen` sends a Paste without text, and the device pastes its own clipboard. serve-sim's client does the same [observed: `DeviceScreen.tsx`; serve-sim `client/client.tsx`, `client/utils/keyboard-paste-gate.ts`]. Held shortcut repeats are suppressed until V keyup or focus loss, including after the first paste event. Command+C stays keys unless the host supplies `DeviceScreen.onCopy` and the device supports Copy. That callback owns the browser clipboard write; the C key is not sent again. Held repeats are suppressed until keyup or focus loss.
- Clipboard actions use serve-sim's shared Command+V and Command+C path, which prepares the foreground app's editing shortcuts while preserving a saved OFF setting (LLP 0010). The client adds no clipboard-specific keyboard policy [observed: `pasteText` and `copyText` in `useIosDevice.ts`].

### Dashboard

The Hub dashboard reads and writes the browser clipboard for HubClient. Paths in this part are relative to `packages/@expo/hub-components/src/dashboard`.

- The toolbar under the device has one Clipboard menu before Rotate, with Copy from Simulator and Paste from Device in that order, as in serve-sim. Each item appears only when the device offers its capability. The menu is disabled while either clipboard action is pending, and its button then shows a spinner in place of its icon; keyboard Copy also ignores new requests until the pending action settles. serve-sim leaves its menu items enabled. Clipboard notifications are centered over the bottom of the device frame, including when sidebars resize, and let device taps pass through. Screenshot notifications keep their separate toaster at the bottom-right of the viewport [observed: `StreamControls.tsx`, `ClipboardToaster`, `StreamPanel.tsx`].
- Paste from Device reads the browser clipboard with `navigator.clipboard.readText()` and calls `pasteText(text)`. The latest Paste wins: each newer Paste cancels an older toolbar Paste. An older Paste that still reads the browser clipboard never pastes late, and an older Paste in flight shows no result. A newer Paste of another caller, such as the Clipboard section, also removes the older Paste's toast. The hook sees each new Paste from `clipboardActionId`, also while `clipboardPending` stays `paste`. serve-sim's preview has the same rule [observed: `useClipboardToast` in `ClipboardToast.tsx`; serve-sim `client/hooks/use-clipboard-toast.tsx`].
- Copy from Simulator calls `copyText()` and writes the text with `navigator.clipboard.writeText()`. Empty text clears the browser clipboard.
- When the browser does not read or write its clipboard (no API, permission denied, or page not focused), the dashboard opens the inspector's Clipboard section. There the user pastes into a text field, or copies the text from a read-only field. The section's Copy button first tries `navigator.clipboard.writeText()`, then selects the field and runs `document.execCommand('copy')`, as serve-sim's copy fallback (`copyTextViaSelection`). Only when both fail does it say "Copy failed. Press Command+C or Ctrl+C to copy the selected text", with the text still selected. The section needs no clipboard permission [observed: `copyFieldSelection` in `browserClipboard.ts`; serve-sim `client/utils/share-link.ts`]. It takes the place of serve-sim's paste field and Copy button in a toast, and uses their labels: Send for the paste field, and Copy for the copied text [observed: `ClipboardSection.tsx`; `onClipboardFallback` in `packages/expo-device-hub/src/Dashboard.tsx`; serve-sim `client/components/app-toasts.tsx`].
- The toasts use serve-sim's texts and statuses [observed: `CLIPBOARD_TEXT` in `ClipboardToast.tsx`; serve-sim `client/hooks/use-clipboard-toast.tsx`]:

  | Step                                                                                 | Status  | Text                                                                     |
  | ------------------------------------------------------------------------------------ | ------- | ------------------------------------------------------------------------ |
  | Paste in flight, after the browser clipboard is read, or a Command+V paste with text | pending | Pasting into the simulator…                                              |
  | Paste done                                                                           | success | Pasted into simulator                                                    |
  | Browser clipboard empty                                                              | success | Device clipboard is empty                                                |
  | Browser clipboard not readable                                                       | info    | Paste in the Clipboard section to send it to the simulator               |
  | Copy in flight                                                                       | pending | Reading simulator clipboard…                                             |
  | Copy done                                                                            | success | Copied from simulator, or Simulator clipboard is empty                   |
  | Empty Copy, browser clipboard not writable                                           | error   | Simulator clipboard is empty. The browser clipboard still has older text |
  | Copy, browser clipboard not writable                                                 | manual  | Ready — one click to copy in the Clipboard section                       |
  | Paste or Copy failed                                                                 | error   | The client's error                                                       |
  | Key that serve-sim could not release                                                 | error   | The client's `clipboardWarning`, in a toast of its own                   |

  The toast icon has the color of serve-sim's status dot: info for pending and info, success, warning for manual, and danger for error. Hub success shows for 1.5 s, rather than serve-sim's 3 s; errors show for 3 s. Manual shows for 12 s, as serve-sim's manual toast does. The info toast that points to the Clipboard section also shows for 12 s. It takes the place of serve-sim's paste-field toast, which stays until the user acts. Only the two texts that point to the Clipboard section are not serve-sim's own.

- A toolbar action reports its result from its own call, because only the call knows the browser step and keeps its result after a newer action replaces the fields. `StreamPanel` gives `DeviceScreen` the hook's `pasteText` and `onCopy`, so Command+V and Command+C use the same browser clipboard and feedback paths as the menu. As serve-sim's `pasteText`, a Command+V paste with text shows Pasting into the simulator… and then Pasted into simulator. A Command+V without text, where the device pastes its own clipboard, shows only its error, as serve-sim's fallback does [observed: `useClipboardToast`, `StreamPanel.tsx`; serve-sim `client/client.tsx`].
- A Paste that a replaced helper interrupts fails (see Clipboard above), so a Command+V paste shows an error toast, not a success [observed: `useClipboardToast`; `clipboardIdentity` in `useIosDevice.ts`].
- The Clipboard section shows the result of its own Paste and Copy in its notes, and no toast shows it, so each error shows once. From the client fields, the toasts show only `clipboardWarning`, for every action [observed: `useClipboardToast`, `ClipboardSection.tsx`].
- The Clipboard section keeps the state of its Paste and its Copy apart: a Copy during a Paste keeps Send disabled and Pasting into the simulator… shown. The section shows the same texts as the toasts for its own Paste and Copy. When `hardwareKeyboardConnected` is false, it offers turning it on as a troubleshooting step. Its keyboard note uses the client's last-known state, which the settings poll refreshes after another viewer changes it. serve-sim has no such note, so the toasts do not show it [observed: `HARDWARE_KEYBOARD_NOTE` in `ClipboardToast.tsx`, `ClipboardSection.tsx`].

### Browser clipboard writes

Browser clipboard writes from toolbar Copy are serialized. An older write that has already started cannot be cancelled; a newer result waits for it and writes last. A queued write whose action has been superseded is skipped [observed: `copyWrites` in `ClipboardToast.tsx`].

Clipboard fallbacks belong to the selected device and are discarded on a selection change. A new fallback clears an earlier inspector error. A new inspector Copy clears its previous result before reading, including on failure. Key warnings are shown even when React batches an action's start and completion. The toolbar wraps at narrow widths; its measured height reserves space below the stream [observed: `Dashboard.tsx`, `ClipboardSection.tsx`, `ClipboardToast.tsx`, `StreamPanel.tsx`].

## Screenshots

`DeviceClient.screenshot(options?)` forwards optional `maxWidth`, `format`, and
`quality` fields to the backend screenshot endpoint on iOS and Android. An
omitted options object preserves the existing native-resolution PNG request.
The result retains the response Blob MIME type and artifact headers; older
backends may ignore options, so callers inspect `blob.type`. This adds no
website or dashboard UI selection [observed: `screenshot.ts`, `types.ts`,
`useIosDevice.ts`, `useAndroidDevice.ts` in `packages/@expo/hub-client/src`].

## Orientation

`DeviceClient.setOrientation` turns the device to one pose from `capabilities.orientation`, on both platforms. Both use the same four poses, named as serve-sim names them [observed: `Orientation` in serve-sim `src/native.ts`; `COUNTERCLOCKWISE_POSES` in serve-emu `src/adb.ts`], with Rotate order supplied by each backend [observed: `orientation.ts`, `useIosDevice.ts`, `useAndroidDevice.ts`]. One hook, `useDeviceOrientation`, holds the choice for both, as `useDeviceLocation` holds the location; each platform supplies a backend [observed: `useDeviceOrientation.ts`].

- **Choice and answer**: `orientation` shows a choice at once, `orientationPending` stays true until the backend answers, and `orientationError` keeps the last failure, like `appearance` and `location`. Each device has one writer for the hook's life, so its requests run one at a time, also across a token change or after the device is selected again, and a choice made while one is in flight replaces the queued one; only the newest answer or failure is shown [observed: `latest-writer.ts`]. Another device does not wait for it. A retired backend's queued choice is dropped, while its request in flight finishes. Rotate chooses the pose after the one shown, which a choice updates at once, so two Rotate calls before a render step through two poses [observed: `useDeviceOrientation.ts`]. After the answer, the choice stays until a report that started after it shows that pose, or until the 1.5 s readback grace has passed, because a report can still show the pose from before the change and an app can keep its own orientation [observed: `useDeviceOrientation.ts`].
- **Unavailable**: `orientationUnavailable` gives the reason a change cannot go out now, or null. iOS reports `input-unavailable` while the helper input socket is not admitted or the helper reports `inputUnavailable`, because the pose goes over that socket, and the input queue drops a choice after 1.5 s. The video stream does not matter: video can fail while input works, and the reverse. A call still tries and can fail with `orientationError`. Android sends over HTTP. New reasons can be added [observed: `useIosDevice.ts`, `useAndroidDevice.ts`].
- **iOS** sends the pose through the input queue. The send is the answer. serve-sim pushes a report only when the pose changes, so the choice also ends when the readback grace ends. A choice that the queue has not sent within its 1.5 s age limit fails. Rotate is a choice of the next pose, as on Android ([LLP 0003](0003-serve-sim-http-api.spec.md#rotation-readback)) [observed: `useIosDevice.ts`]. Without a known observed physical pose (an older helper, or an unknown observed pose), an iPhone Duo steps through the poses clockwise, in `CLOCKWISE_ORIENTATIONS` order, as Xcode's Device Hub turns it; with one, it uses the physical order in the next item. On the Duo, Rotate and `setOrientation` also turn the 3D view by the same quarter turns at once and forget the native preset. `useDeviceOrientation` reports each accepted choice with the pose before it (`onChoose`), so two choices before a render turn the view as far as the device, which a rotation clears; the Duo then waits for the rotation's readback before it follows the hinge again ([LLP 0004](0004-serve-sim-hinge-controls.explainer.md#live-pose-observation)) [observed: `turnDuo` and `clockwiseQuarterTurns` in `useIosDevice.ts`, `orientation.ts`, `onChoose` in `useDeviceOrientation.ts`].
- **Observed iOS devices** publish physical pose separately from app interface orientation. For a confirmed non-hinge device, or a Duo that also advertises physical control, with a known `deviceOrientation`, `orientation` uses physical pose names. A null `deviceOrientation` means the pose is unknown: the observer has no current sample, or it cannot name the pose. The controls then use the legacy readback (`orientation` of the helper config), the legacy Rotate order and unmapped commands, so Rotate still advances. Ordinary devices translate landscape choices to the opposite legacy interface command and Rotate follows `CLOCKWISE_ORIENTATIONS`. Duo sends an explicit physical target independent of panel mounting and retains its clockwise physical order: portrait → landscape_left → portrait_upside_down → landscape_right. Its 3D turn converts the physical choice to the legacy quarter-turn convention. A portrait-locked app cannot reset its Rotate cursor. Older helpers retain their existing behavior. Android retains `DEVICE_ORIENTATIONS`. Face-up and face-down native physical observations report no orientation choice once the readback grace ends [observed: `usesNativeDevicePose` and `orientationBackend` in `useIosDevice.ts`, `deviceOrientationForPose` in `orientation.ts`].
- **Android** sends `POST /api/orientation` with a 10 s timeout on the request's signal, which also ends the body read, as in the `/api` poll; a timeout is reported and not retried [observed: `android-orientation.ts`]. The answer's `pose` replaces the choice, and each `/api` poll is a report [observed: `useAndroidDevice.ts`].
- **Older serve-emu servers** do not send `pose` in `GET /api`. HubClient then sets `capabilities.orientation` to `false`, keeps `orientation` null, also after a Rotate, and ignores `setOrientation`, because it cannot show which pose the device is in. Rotate still works: it alternates between `portrait` and `landscape_right`, sent as `portrait` and `landscape`, which lock rotation 0 and 1, from the last choice or, without one, from the frame's aspect. Before the first `/api` answer the kind of server is not known, so Rotate waits [observed: `useAndroidDevice.ts`, `android-orientation.ts`].
- **`screen.framesUpright`**: serve-emu frames already show the display as it faces, so Android sets `framesUpright` and `DeviceScreen` never turns the video. serve-sim can send raw portrait frames for a turned simulator, which `DeviceScreen` turns [observed: `streamGeometry` in `orientation.ts`]. The reported pose comes from the 1.5 s `/api` poll, and the frame size changes first, so Android adds the pose to `screen` only while both show the same portrait or landscape shape [observed: `useAndroidDevice.ts`].
- **Dashboard**: Device options always has an Orientation row for a selected device, so its rows do not change while the device connects or reconnects ([LLP 0000](0000-expo-device-hub.explainer.md#steady-inspector)). The select is free while the client offers poses in `capabilities.orientation` and has a pose in `orientation`, from a pick or a report. Without poses or a pose it is locked and shows a placeholder, so with an older serve-emu server, which offers none, it stays locked. The select shows `orientation`, so a pick appears at once, and `orientationError` under its label. The select and Rotate are disabled while `orientationUnavailable` is set, and show its reason as text; the dashboard does not check the platform, stream status or recording itself [observed: `DeviceOptionsSection.tsx`, `StreamControls.tsx`, `rotation-availability.ts` in `packages/@expo/hub-components/src/dashboard`].

## Single-device sessions

The standalone Hub accepts `--platform ios|android --single-device <id>`; iOS
requires a simulator UUID and Android requires an adb serial. Like the other
standalone CLI options, its environment setting is ignored in plugin mode. The server
propagates that startup identity to the backend and shell. Device discovery and
agent activity expose only that ID. The dashboard keeps its left sidebar and
toggle, so the sidebar lists only that device, above its inspector. It shows no
device lifecycle controls: no boot or create picker, no Shut down, no Remove, and
no Start in the missing-device view. A missing device does not cause selection
of another device
[observed: `packages/expo-device-hub/src/server/single-device.ts`, `src/Dashboard.tsx`].

The left sidebar stays because it holds the inspector. Single-device mode first
removed the whole left sidebar, when the inspector had its own right sidebar.
Then the inspector moved into the left sidebar, and locked sessions lost it.
The session is locked to one device, and the device lifecycle is managed outside
the dashboard. [confirmed: Krystof Woldrich, 2026-11-09, single-device mode keeps
the left sidebar and removes the device lifecycle controls from the dashboard]

Boot, shutdown and remove share request parsing and one lifecycle policy check
[observed: `src/server/index.ts`, `src/server/single-device.ts`].

The Hub rejects create and delete requests, lifecycle requests for another
identity, and every route or socket for the other platform. The iOS adapter
passes serve-sim's single-device policy through without bypassing either token
gate. The Android adapter pins omitted `device` parameters, rejects conflicting
ones, and closes its fleet listing, selection and AVD launch/stop routes before
calling the backend. AVD names are not accepted as lifecycle replacements for an
adb serial. The server still accepts shutdown of the session device, and boot of
the original iOS simulator, from clients other than the dashboard. Android may
reconnect under its original serial
[observed: `src/server/index.ts`, `src/server/serve-sim.ts`, `src/server/serve-emu.ts`,
`allowsSessionDeviceAction` in `src/server/single-device.ts`].

The [serve-sim policy](0003-serve-sim-http-api.spec.md#single-device-sessions)
explains helper and control-channel restrictions. A single-device session is
an application policy layered on authentication, not host-wide device isolation.

## Recording lock

On Android, turning the device or changing the stream can end the host screen recording. The Hub README says that rotation invalidates the recording and that the recording continues across a capture restart only when the encoder configuration is unchanged, and the Device options section disabled these controls "because this would interrupt the recording" before this lock moved into the client [observed: `packages/expo-device-hub/README.md`, `DeviceOptionsSection.tsx` on `main` before this change]. `DeviceClient.recordingLock` is `status-unknown` until the first recording status arrives and `recording` while it is waiting, recording or finalizing, and null otherwise; `recordingControlsLocked` is true while it is set, and `orientationUnavailable` reports it as `recording-status-unknown` or `recording` [observed: `recordingLockReason` and `recordingOrientationUnavailable` in `screen-recording.ts`]. `rotate`, `setOrientation`, `updateStreamSettings`, `setStreamSource` and the three gRPC setters are silently ignored meanwhile, so the Hub dashboard disables its controls and picks its explanation from this one value instead of checking the status itself [observed: `useAndroidDevice.ts`, `DeviceOptionsSection.tsx`, `StreamControls.tsx`, `StreamOptionsSection.tsx`]. A recording whose status reports `independent: true` has its own encode in the emulator capture agent, so nothing that the client changes can end it, and `recordingLock` is null for it ([LLP 0023](0023-android-recording-independent-of-stream.rfc.md#hubclient)); a status without the field keeps the lock [observed: `recordingLockReason` and `screenRecordingIndependent` in `screen-recording.ts`]. Once every recording is independent, `recordingLock` is always null and `recordingControlsLocked` always false, and `recordingControlsLocked` is then deprecated. The three places that send these changes check the lock: `putStreamMode`, `updateStreamSettings`, and the orientation backend, which `useDeviceOrientation` asks when a call comes and again when a waiting choice's turn comes. A direct call is ignored, and a choice that waited behind another request is cleared; neither sets an error [observed: `useAndroidDevice.ts`, `useDeviceOrientation.ts`]. iOS reports no recording and never locks.

Fold commands follow the same lock, unless the recording status reports `followsFold`: serve-emu then records a foldable on a fixed canvas, so a fold does not end the recording ([LLP 0018](0018-serve-emu-fold-recording.spec.md#fold-during-a-recording)). `DeviceFold.unavailable` carries the lock's reason while it applies to fold, the Android fold adapter rejects commands with an `error` then, and the Hub dashboard disables Fold settings from it [observed: `foldRecordingLock` in `screen-recording.ts`, `useAndroidFold.ts`, `DeviceOptionsSection.tsx`].

The lock is temporary. The team plans to record the screen in a way that survives rotation and stream changes; then this lock can go [confirmed: Krystof Woldrich, 2026-10-27]. Since LLP 0023, only a recording without the emulator capture agent still needs it (Decision 2c there) [confirmed: Krystof Woldrich, 2026-11-13].

## Hub shutdown

- On `SIGINT` and `SIGTERM`, the `expo-device-hub` CLI stops Android recording and calls serve-sim's `dispose()` at the same time. It exits after both, within its 60 s shutdown deadline [observed: `shutdownServeSim` in `packages/expo-device-hub/src/server/serve-sim.ts`, `packages/expo-device-hub/src/server/cli.ts`].
- `dispose()` first waits for a clipboard setup that is still running, then releases what the preview set up. So a device does not keep the capability loader after the CLI stops. A failed release is logged and does not change the exit code: serve-sim's own `exit` listener tries again (LLP 0010), and a deleted simulator also fails here with nothing left to release. Only a failed Android stop exits 1.
- Under `expo start`, the host owns the signals and exits at once, so nothing calls `dispose()`. Only serve-sim's `exit` listener runs, and a setup that is still running at that moment is not released.

## App permissions

Both iOS UIs read `permissions.list` when their permission section opens, after a
write, on focus, and every five seconds while the section is open. The Hub also reads when its shared control
channel reconnects; the standalone preview retries through its existing control
socket. Writes never set an optimistic granted/denied state. A page reload or
helper replacement reads the services again. Request generations reject reads
for an old target and reads that overlap newer writes. Pending writes stay owned by
the device/app across target changes and control-channel reconnection until their
readback finishes. Backend replacement invalidates cached rows and reads while
retaining pending writes. iOS ownership includes the middleware URL as well as
the Simulator and app, so equal UDIDs on different hosts remain independent. [observed:
`ios-permissions.ts`, `useIosDevice.ts`, `useAppPermissions.ts`; serve-sim
`client/components/app-permissions-tool.tsx`]

The standalone preview reads `permissions.list` when its permission section opens,
after a write, on focus and every five seconds while open. It reads services again
after reload instead of treating the command acknowledgement as state. A poll or
focus event skips a read already in progress for the current view. Reopening the
section discards replies from the previous view and requests a fresh read when
no write is active. Mutation failures stay visible across collapse and reopen.
A target change or a new write clears them. A successful refresh clears read
errors. A failed read keeps the last confirmed rows for that target and shows
its error alongside any mutation error. A pending write clears only after a
successful readback.
The preview waits up to 135 seconds per request so a silent socket cannot prevent
later recovery reads.
Location Always has a separate selection, including Reset for undetermined state.
[observed: serve-sim `client/components/app-permissions-tool.tsx`;
serve-sim `__tests__/fixtures/permissions-ui.child.ts`]

Closing the whole Tools panel unmounts the section and discards its local state.
Expanding the permission section after reopening reads behind any earlier server-queued write. [observed: serve-sim
`client/components/tools-panel.tsx`, `host-actions.ts`]

The backend services, persistence boundaries and notification startup limitation
are described in [LLP 0003.000](0003.000-simulator-permissions.explainer.md). The Hub exposes iOS
permission controls only when an active client has the typed host-action channel.
An older serve-sim without normalized permission readback reports an update error.
[observed: `useIosDevice.ts`, `ios-permissions.ts`]

The iOS inspector keeps the Permissions section and its expanded state while
the connection starts. The Hub and standalone preview clear the app target on a
serve-sim `foreground-clear` event ([LLP 0003](0003-serve-sim-http-api.spec.md#routes)). The Hub
refreshes after reconnect when the foreground app has loaded rows or pending
writes, even with the Permissions section collapsed. [observed: `useIosDevice.ts`;
`packages/@expo/hub-components/src/dashboard/InspectorSections.tsx`; serve-sim
`src/client/client.tsx`]

In screen-only mode both adapters keep the same permission backend for the
same device and credentials. Closing the inspector drops idle rows. In the
default mode, a cleared foreground app keeps them, so the same app shows its
cached rows when it comes back to the foreground. A pending
write keeps its own ordered readback, so reopening does not invalidate that
reply or duplicate the request. If a write fails while hidden, recovery waits
until the same app is active again. Other permission lists stay lazy [observed:
`useAppPermissions.ts`, `useIosDevice.ts`, `useAndroidDevice.ts`,
`__tests__/screen-only.test.tsx` and `__tests__/use-app-permissions.test.tsx`].

The Hub allows 125 seconds for permission replies, covering serve-sim's default
120-second execution budget. Queue waits or a raised `SERVE_SIM_ACTION_TIMEOUT_MS`
can exceed it.
Lost replies retain pending ownership until a successful ordered readback.
[observed: `exec-ws.ts`; serve-sim `host-actions-utils.ts`; `useAppPermissions.ts`]

A poll keeps the pending-write IDs it saw when it began, even after those writes
finish, so a stale snapshot cannot revert their confirmed state. One poll runs per
target and backend generation. A new target or backend can start reading while
an earlier poll settles. Refresh skips targets with an active write because the
backend reads back state after an acknowledged mutation. A failed mutation or
readback keeps ownership until an ordered recovery read succeeds. If the
mutation was acknowledged and only its readback failed, a successful read clears
that alert. An error from the mutation itself survives background refreshes until
a new mutation. If both steps fail, the section shows both errors. Changing
targets hides the old target's error; returning to a target with an unresolved
write restores its retained error.
The shared Permissions section offers Retry for a failed read or an unresolved
write. After successful recovery, Retry disappears and any mutation error remains
visible. The section refreshes on interval and focus while open. Android
permission requests have a 60-second browser deadline so a lost response cannot
prevent further reads. The server still orders recovery behind earlier writes.
[observed: `useAppPermissions.ts`, `android-permissions.ts`; serve-sim `app-permissions-tool.tsx`; regression
coverage in `__tests__/use-app-permissions.test.tsx`, `__tests__/ios-permissions-recovery.test.tsx`, and serve-sim's
`__tests__/fixtures/permissions-ui.child.ts`;
`packages/@expo/hub-components/src/dashboard/PermissionsSection.tsx`;
`packages/@expo/hub-client/src/__tests__/android-permission-ordering.test.tsx`]

Android's server serializes permission grants, revokes, resets and reads per
serial/package. Reset holds its slot across both its initial read and its final
mutation. A lost HTTP response does not cancel the operation, so a later recovery
read waits for earlier work instead of unlocking controls with pre-write state.
Different targets can run concurrently. The queue holds up to 64 operations
overall and 32 per emulator so one emulator cannot take every slot. A mutation
waiting for its turn fails after ten seconds
and never executes. Timer expiry is final even if the timer fires before the
monotonic deadline; the deadline also rejects overdue work when the timer callback
is delayed. Status reads share the same ordering and capacity limit but have no
queue-wait deadline: a readback must wait behind another active mutation instead
of turning an acknowledged write into a persistent timeout error. Its ADB call
still has the existing ten-second timeout, including executor queue time.
Both HTTP paths return `504` with `deadline-exceeded` for mutation queue expiry
and `429` with `queue-full` for overload. The standalone API disables Bun's HTTP idle
timeout for permission operations so the queue and ADB can return their result.
POST bodies still use the default timeout during parsing. An expired mutation keeps
its slot until earlier work finishes, so callers cannot bypass a running mutation
or grow an unbounded chain. Each ADB call retains its existing timeout. This order
is local to the server process and does not survive a server restart. [observed:
serve-emu `src/permission-requests.ts`, `src/server.ts`, `src/app-management.ts`,
`src/app-permissions.ts`, `src/middleware.ts`; production call classification
coverage in serve-emu `tests/permission-requests.test.ts`]

## Open questions

None at this time.

# LLP 0003: serve-sim API

**Type:** Spec
**Status:** Active
**Systems:** ServeSim, ServeEmu, Hub, HubClient
**Author:** Gabe Debes
**Date:** 2026-09-23
**Revised:** 2026-12-16 (no app process in a microphone `hookHealth`; a microphone action reply keeps the client's spelling of the UDID; Claude Code, directed by Eric Dauenhauer); 2026-12-15 (no `streamSelection` in a microphone action reply; the preview's Microphone tool sends microphone actions only after a change by the viewer; Claude Code, directed by Eric Dauenhauer); 2026-12-14 (microphone actions, `/helper/<udid>/mic/status` and microphone audio frames on `/exec-ws`; Claude Code, directed by Eric Dauenhauer); 2026-12-04 (private serve-sim state directory); 2026-11-27 (foreground app clear event); 2026-11-27 (native permission services and fresh notification initialization), 2026-11-20 (Android automated screenshots and the screenshot probe; Claude Code, directed by Gabe Debes), 2026-11-18 (Android screenshot image options; Codex, directed by Gabe Debes), 2026-11-13 (exec-ws binary screenshots are followed by a `{id, screenshotMetadata}` frame; Claude Code, directed by Gabe Debes), 2026-11-13 (`/api/apps/icon`: serve-emu returns `label`, serve-sim does not; Claude Code, directed by Krystof Woldrich), 2026-11-12 (`/appstate` events carry the app label; Claude Code, directed by Krystof Woldrich), 2026-11-10 (HubClient set orientation; explicit orphan startup; prepared process handoff; rotation readback and app actions; clipboard; server-wide preview sharing; capture reboot status and recording admission; device-state recording manifest; settings and device actions; action catalog; active-display screenshots and observed hinge readback; automated screenshot activity; screenshot resizing and JPEG output; verified sole-display capture without native video), 2026-11-08 (HubClient set orientation; explicit orphan startup; prepared process handoff; rotation readback and app actions; clipboard; server-wide preview sharing; capture reboot status and recording admission; device-state recording manifest; settings and device actions; action catalog; active-display screenshots and observed hinge readback; automated screenshot activity; screenshot resizing and JPEG output), 2026-11-10 (hub-client keeps the legacy orientation controls for an unknown observed pose; Claude Code, directed by Gabe Debes)
**Related:** LLP 0001, LLP 0002, LLP 0003.000, LLP 0026

> File paths such as `src/…` are relative to `packages/serve-sim/packages/serve-sim`, unless the text gives a path from the repository root.

Paths are relative to the mount point, which is `/` for a standalone
`serve-sim` and the `basePath` middleware option when embedded.

## Routes

All are `GET` unless marked. `device` takes a simulator udid and defaults to the
server's selected device.

| Path                                                                                                | What it is                                                                                                                                                                                                                                                                                            |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/healthz`, `/readyz`                                                                               | Liveness and readiness. These remain reachable without a token when `--require-token` is set. `/readyz` answers 503 while a device is still starting.                                                                                                                                                 |
| `/`                                                                                                 | The preview page.                                                                                                                                                                                                                                                                                     |
| `/api`                                                                                              | Current device and stream state, including `execToken`.                                                                                                                                                                                                                                               |
| `/api/screenshot`                                                                                   | `POST`. A still image from the active display, or `?display=<screen ID>`. Defaults to native-resolution PNG; optional `maxWidth`, `format`, and JPEG `quality`.                                                                                                                                       |
| `/api/apps/icon?bundleId=<id>`                                                                      | An installed app's icon, `{ok, bundleId, icon: {mimeType, data} \| null}`: serve-emu's shape, with `bundleId` for `packageName` and no `label` (iOS sends it via `/appstate`). `icon` is null when the icon is only in `Assets.car`. 404 when not installed, 503 when `simctl` cannot answer (retry). |
| `/api/pasteboard`                                                                                   | `POST` reads the simulator pasteboard as `{ok, text}`; `?copy=1` presses Command+C first; `PUT` with `{"text": …}` writes it. See [Pasteboard](#pasteboard).                                                                                                                                          |
| `/helper/<udid>/recording/video`                                                                    | `GET` reports whether a recording is active; `POST` starts, `PUT` renews, and `DELETE` finalizes a native-size H.264 recording. Mutations require a recording ID; when `--require-token` is set, they also require its bearer token.                                                                  |
| `/helper/<udid>/mic/status`                                                                         | The state of the simulated microphone feed, in the form for a remote viewer. See [Microphone actions](#microphone-actions).                                                                                                                                                                           |
| `/api/events`, `/api/event-log`, `/api/event-log/events`                                            | Device events and the recorded log.                                                                                                                                                                                                                                                                   |
| `/metrics`                                                                                          | CPU, memory and network samples, one per second.                                                                                                                                                                                                                                                      |
| `/logs`, `/ax`, `/appstate`                                                                         | Device log, accessibility tree, foreground app.                                                                                                                                                                                                                                                       |
| `/grid/api`, `/grid/api/catalog`, `/grid/api/status`, `/grid/api/status/events`, `/grid/api/memory` | Grid state, bootable device types, status and host headroom.                                                                                                                                                                                                                                          |
| `/grid/api/start`, `/grid/api/shutdown`                                                             | `POST`. Boot or shut a device down.                                                                                                                                                                                                                                                                   |
| `/grid/api/devicekit-chrome`, `/grid/api/device-placeholder-asset`                                  | Static artwork for the grid UI.                                                                                                                                                                                                                                                                       |
| `/devtools`                                                                                         | Inspectable WebKit targets, each with a `webSocketDebuggerUrl`.                                                                                                                                                                                                                                       |
| `/devtools/highlight`, `/devtools/release`                                                          | `POST`. Highlight a node, release the inspector.                                                                                                                                                                                                                                                      |

`/metrics`, `/logs`, `/ax`, `/appstate`, `/api/events` and `/grid/api/status/events`
are server-sent event streams; the rest return JSON.

Each `/appstate` foreground message is `{bundleId, pid, isReactNative, label}`. The server reads
`label` (`CFBundleDisplayName`, else `CFBundleName`, or `null`) from the bundle path that
simctl reports (`src/foreground-app-details.ts`). A known React Native shell (Expo Go)
is reported at once without `label`, so the reload control does not wait for simctl; its
`label` follows in a second event for the same bundle id and pid. A client cannot read the name with
`app.infoPlist` everywhere: on an EAS iOS 27.1 worker, simctl reports Apple's apps under
`/private/var/run/com.apple.security.cryptexd/mnt/…`, outside `ALLOWED_ROOTS`, and
`app.infoPlist` refuses that path [observed: 2026-11-12, staging session].

The stream sends a named `foreground-clear` event with JSON `null` when the
tracked app leaves the foreground or an initial snapshot has no app. A clear
retires pending metadata so a slow lookup cannot restore the old app.
[observed: `src/foreground-tracker.ts`, `src/middleware.ts`]

## Recording video

Use `serve-sim record-video --udid <udid> --output <empty-dir>` against a
running session. The CLI owns and renews the recording lease;
SIGINT stops it and waits for `recording.mp4` and `session.json`. The server
also attempts to finalize active recordings during shutdown. One recording may
run per device. The manifest retains the required record-sim upload fields and
may include a `deviceStates` timeline. Older manifests without that field remain
valid [observed: `Sources/StreamingPolicy/RecordingManifest.swift`]. See
[device-state metadata](0001-serve-sim-video-pipeline.explainer.md#device-state-metadata)
for the timeline contract, and
[Video pipeline and recording](0001-serve-sim-video-pipeline.explainer.md)
for frame handling and limits.

To control recording directly, `POST` a JSON body such as
`{"start":true,"output":"/path/to/empty-dir","recordingId":"client-id"}`.
The server accepts the JSON body even with `Content-Type: text/plain`.
Send `x-recording-id: client-id` on `PUT` to renew the lease and on `DELETE`
to finalize; `DELETE` returns the manifest path. `GET` returns
`{"active":true}` while recording is starting, active, or finishing, and
`{"active":false}` otherwise. Use a new empty output directory for each
recording; an existing `recording.mp4` or `session.json` is preserved. A
`DELETE` that arrives before its `POST` cancels that recording ID for two
minutes. Repeating `DELETE` during or after finalization returns the same
result until another recording starts.

### Recording reboot state

During an intentional capture reboot, `/webrtc/stats` includes `capture.rebooting: true`
until capture resumes from fresh frames. Serve-sim preview watchdogs defer failure classification
while it is true. An absent field on older hosts does not imply a pause. New recording
POSTs receive HTTP 503 `capture_rebooting`; an existing recording still accepts lease
renewal and stop [observed: `Sources/SimNative/CaptureEngine.swift`, `src/device-session.ts`, and
`src/client/hooks/use-webrtc-stream.ts`].

## Pasteboard

`POST /api/pasteboard` reads the simulator pasteboard; `PUT /api/pasteboard` with
`{"text": "…"}` writes it. Besides the token, both need a browser `Origin`: the
preview's own origin or one that the CORS policy allows. A request without an
`Origin` gets 403. Text over 4 MiB, in either direction, returns 413. A read
that neither `simctl pbpaste` nor the app reader can answer returns 503 with a
message that says what to do next. The `PUT` body can be up to 8 MiB, to leave
room for JSON escaping. Responses are not cached.
[LLP 0010](0010-serve-sim-clipboard.explainer.md) explains the design.

When `simctl pbpaste` fails, a read can ask the app reader. Before it asks, it
grants the target app pasteboard access with `simctl privacy`. A read that
fails after the grant also leaves it. serve-sim never undoes the grant. It is
stored in the simulator's privacy (TCC) database. On an iOS 26.4 simulator, it
stayed after a reboot. It also replaced a Deny that `simctl privacy revoke`
stored. While it stayed, the app got no "Allow Paste" prompt.
`xcrun simctl privacy <udid> reset pasteboard <bundle-id>` returns the app to
the prompt. A later read through the app reader grants access again. Do not
use `revoke`. On that simulator, it stored a Deny, and pasteboard reads in the
app then got empty text with no prompt. `--disable clipboard`, or
`clipboard: false` for `simMiddleware`, prevents the grant.
[LLP 0010](0010-serve-sim-clipboard.explainer.md#the-pasteboard-grant-stays)
gives the details.

`POST /api/pasteboard?copy=1` is Copy: the server presses Command+C in the
device's input queue, waits for the pasteboard to change, and returns the copied
text. It returns 504 when the app does not change the pasteboard within 5 s, and
409 when the device has no input session or another process holds the pasteboard
lock for more than one second. A lock conflict says "Simulator clipboard is busy.
Try again." Copy checks and installs `ServeSimPasteboard.app` under that same lock
(`com.expo.serve-sim-pasteboard`) on the simulator when it is missing or
differs from the copy that serve-sim ships. Each Copy grants it pasteboard
access. The app and the grant stay after Copy, and the app shows on the Home
screen. `--disable clipboard`, or `clipboard: false` for `simMiddleware`, does
not prevent this.

## Single-device sessions

`--single-device <udid>` and `simMiddleware({ singleDevice: udid })` bind a preview
session to one concrete simulator UUID. The CLI rejects multiple or conflicting
targets and helper-only run modes before resolving or booting a device. The
policy survives a shutdown or reconnect; it never chooses a replacement
[observed: `src/index.ts`, `src/single-device.ts`].

Discovery, catalog and status feeds include only that simulator. Scoped discovery
does not reap another device's state or prune its runtime caches. HTTP query
parameters, helper path segments, lifecycle request bodies, control actions,
simulator settings and SSE subscriptions reject a different target. Omitted
control targets use the pinned UUID. `server.detach`, `server.kill` and
`home.watch` are unavailable because they act outside this session. The device
sidebar and every entry point that opens it are omitted. This restriction adds
to the existing authentication and origin gates; it never grants access
[observed: `src/middleware.ts`, `src/socket/server-control.ts`, `src/client/client.tsx`].

Path-only `file.readBase64` and `app.infoPlist` actions retain their existing
host-scoped allowed roots, including files belonging to another Simulator. The
device policy does not sandbox filesystem reads [confirmed: Gabe Debes,
2026-10-26, accepted host-scoped reads; observed: `src/host-actions.ts`].

Start and shutdown share lifecycle-body validation and refusal responses
[observed: `src/middleware.ts`, `resolveLifecycleDevice`].

The original simulator may reboot or start again. WebKit inspection is disabled
because the bridge cannot reliably map its targets to a simulator UUID. The
middleware uses same-origin helper routes in this mode. The restriction covers
this server's interfaces, not independently launched servers or host tools
[observed: `src/middleware.ts`].

## Preview layout

The preview centers the simulator within the area between docked panels, and
uses that same width for its resize limits. Panel constraints do not overwrite
the chosen frame width or its persisted scale; closing the panel restores that
width unless the user resized it. Dragging uses a separate transient width; a
gesture ending at its starting width preserves the previous preference. Below the desktop breakpoint,
panels overlay the preview and do not change its horizontal padding. A panel
also overlays when docking it would leave less than the minimum simulator width
plus its page gutters. Presentation mode uses the full viewport. Soft-keyboard
height handling remains owned by the existing viewport logic
[observed: `src/client/utils/simulator-viewport.ts`,
`src/client/hooks/use-simulator-resize.ts`, `src/client/client.tsx`].

## Prepared process handoff

Only servers started with `--orphan` offer process ownership to the local
`serve-sim <udid> --adopt` CLI. Matching preview settings alone do not opt in
[confirmed: Gabe Debes, 2026-10-26]. HTTP and `/exec-ws` do not expose session ownership or handoff reconfiguration, even to a
preview-token holder. Ordinary `egress.status`/`egress.set` policy actions for an
already-owned resident device are described below; they do not expose session
ownership or configuration handoff. The CLI uses a private Unix socket, not the preview server
[observed: `src/session-owner.ts`, `src/middleware.ts`].

### Egress policy controls

The right Tools panel uses authenticated typed host actions `egress.status`
(`udid`) and `egress.set` (`udid`, `enabled`). The existing selected-device policy
applies. Status reports `{ available: false }` for unenrolled devices and devices
outside this server's session ownership. A mutation requires resident enrollment
owned by this server and runs under its device lock, with native policy self-check
before success. It cannot enroll, reboot or claim a session. Existing connections
and in-flight operations are left alone [confirmed: Gabe Debes, 2026-10-29, right-panel controls and narrowed
egress boundary; observed: `src/egress.ts`, `src/host-actions.ts`].

The server creates its owner socket and separate random authority in a private
0700 directory under canonical `/tmp`, with 0600 socket and authority files. This
directory is outside the host actions' file roots regardless of custom state or
temporary directories. Local discovery state is keyed by the server port and contains its owning PID,
startup device and directory reference; neither owner state nor authority enters public preview
state. The CLI checks file type, OS user, permissions, process identity and startup
compatibility before claiming the process. The preview bearer token is not owner
authority [observed: `src/session-owner.ts`, `src/host-paths.ts`].

A compatible local claim consumes the handoff before native configuration starts.
The server closes its owner listener and removes the authority, rejecting concurrent
or later claims. Invalid owner credentials or incompatible identity do not consume
it; malformed configuration or failed native setup does. The caller must replace
the process after a failed claim [observed: `src/session-owner.ts`].

Adoption applies stream settings, STUN/TURN, CORS/frame origins, sharing, screenshot
artifacts, and network capture fields/upstream before the CLI reports success.
An orphan restricts requests to its startup device while awaiting ownership.
Adoption selects an exact UDID separately from the immutable server identity;
`--single-device` may restrict the job to that selected UUID. The private owner
prepares/boots a new target through the normal dylib path while keeping its server
PID and port [confirmed: Gabe Debes, 2026-10-28]. An unclaimed orphan permits only GET/HEAD `/healthz`, `/readyz` and authenticated
`/api` probes. It refuses input, actions and subscriptions until the private handoff
succeeds, so old preview streams cannot survive a device selection. Its state
probe has no clipboard initialization side effect. Consuming a private claim
synchronously cancels future background warmup, even if parsing or later setup
fails. The middleware retires prior native input before selection. UI selection and private
adoption share the in-process device lifecycle (`src/device-lifecycle.ts`), using
the existing `src/device.ts` boot/shutdown commands. The owner hands over a target this
process already prepared after bootstatus, and joins warmup only for a target that is not
the first. It unpublishes unused devices before reporting success, then drains their
native/capture sessions and shuts them down in the background after their warmup; the
session stop joins that work. A failed or unconfirmed shutdown is logged, makes the
session stop exit non-zero, and preserves that device's capability ownership and
configuration. Foreign or unreadable ownership
refuses shutdown; cleanup failure keeps the consumed claim unavailable.
The selected native session, capture and optional recording must be ready before
success. Shutdown joins the private configuration task before resource teardown. Without
the flag, adoption restores normal multi-device behavior; an explicit startup
single-device policy cannot be removed or changed [observed: `src/index.ts`,
`src/middleware.ts`, `src/session-configuration.ts`].
Existing captures stop before the job's upstream is applied; requested capture must
be active before success, and app installation/launch follows through normal typed
`/exec-ws` actions. `/exec-ws` is not used to enable capture for this handoff.

The paired adoption flags `--recording-output <absolute-directory>` and
`--recording-id <id>` optionally start the existing native video writer after
stream reconfiguration and before success. The startup JSON then confirms
`recording: { output, recordingId }`. Warmup and adoption without these flags do
not start video. This private owner recording lasts until its exact-ID stop or
server shutdown; it needs no recorder child or lease heartbeat. Existing
`record-video` client leases retain their expiry behavior. The normal authenticated
`DELETE /helper/<udid>/recording/video` with `x-recording-id` waits for native
finalization and returns `{ manifest }`; retrying the same finished ID returns the
same manifest. A disconnected adoption drains in-flight recording startup before
configuration settles; failed adoption still consumes the private claim
[observed: `src/index.ts`, `src/middleware.ts`, `src/session-owner.ts`].

## Preview sharing

`--disable-share` (or the middleware's `disableShare: true`) hides only the
preview's Share button. The setting survives device changes and an empty device
state. It does not change authentication or prevent an authorized viewer from
sharing a token manually [observed: `src/index.ts`, `src/middleware.ts`,
`src/client/components/share-session-button.tsx`, `src/client/client.tsx`].

## Authentication

Without `--require-token`, neither the preview nor recording control requires
a session token. CORS still applies, and a loopback origin is still allowed,
so a page served from any `localhost` port can read an ungated preview.
If the server is reachable over a network in this mode, any reachable client,
including a cross-origin web page using a simple POST, can choose a recording
output directory that the server process can write.
Use `--require-token` when that access should be restricted.

With it, the server mints one session token at startup, prints it, and writes it
to the device's state file. Serve-sim creates the default state directory with
mode `0700` and tightens older default directories owned by the current user
before locking or writing state. The default path must be a real directory
with a parent that prevents replacement by other users. An existing
`SERVE_SIM_STATE_DIR` keeps its configured permissions [observed: `src/state-paths.ts`,
`src/capabilities/runtime/lock.ts`]. Every route is gated as a whole rather than per
route, so a new route is protected by default. `/healthz` and `/readyz` are the
exceptions, because a liveness probe cannot carry a credential.

Recording control requires the bearer token when the preview is gated; its
cookie and query-token forms do not authorize `POST`, `PUT`, or `DELETE`.

There are three ways to present the token, and which one you use depends on what
the client is.

**A header, for anything that can set one.**

```
Authorization: Bearer <token>
```

A request that is not a document navigation may also present `?token=`
directly, and is answered rather than redirected.

**The cookie, for a page the server itself served.** A document navigation
carrying `?token=` is answered with a 302 that sets the cookie and drops the
token from the URL, so it does not linger in the address bar or in history. The
cookie is named `serve_sim_access_<suffix>`, where the suffix is the first eight
hex characters of the token's SHA-256, so several previews can share one browser
profile. Over https a framed preview gets `SameSite=None; Secure; Partitioned` instead,
and is accepted only for a same-origin request or a navigation. Plain http falls
back to `Lax`, since the other attributes require `Secure`. Either way the cookie
has `Max-Age=86400`: a session cookie is gone when iOS evicts Safari in the
background and restores the tab, and the restored page may no longer hold the
token to send again.

**A WebSocket subprotocol, for a browser.** A browser cannot set a header on a
WebSocket and will not send the cookie cross-origin, so a cross-origin caller
names the token as a subprotocol:

```js
new WebSocket(url, [`serve-sim.token.${token}`]);
```

The handshake names a token subprotocol back, because a client that offered
one fails the connection otherwise. The HID and CDP sockets name the entry that
authenticated; `/exec-ws` is served by `ws`, which names the first one offered.
Offering several is fine; every entry is checked, so a stale token alongside a
fresh one still connects. Values outside the RFC 7230 token charset are dropped
rather than echoed.

The exec channel accepts the same subprotocol at its handshake. It also accepts
the token in its first frame. The preview client falls back to that when its
token has characters a subprotocol cannot carry, such as the `=` padding of
standard base64; older clients and a host that forwards an already accepted
socket use it too.

There is no `?token=` fallback on a WebSocket. Query strings are
recorded by proxy and tunnel access logs; request headers and subprotocols are
not.

The preview page receives the token in its injected config as `execToken`.

An embedder can pass its own `execToken` to `simMiddleware`. It must not be
empty, because the exec channel would then accept an empty `token` frame from
any client. Under `requirePreviewToken` it may use only letters, digits, and
`-._~`: these travel unchanged as a bearer, a query, a cookie, and a
subprotocol. `simMiddleware` throws on any other token.

## Allowed hosts

Without `--require-token`, the preview page embeds the session token and `/` is
not gated. A page on another domain that resolves to this machine (DNS
rebinding) is same-origin in the browser, so it could read that token. To stop
it, an ungated preview answers only for `localhost`, `*.localhost`, and IP
addresses; a rebinding page always arrives with its own domain name. Any other
`Host` gets 403 before the page or the token is served, and a WebSocket from
such a host is closed before it can authenticate.

To open an ungated preview on another name (a `.local` name, a tunnel), pass
`--allow-any-host-when-insecure` (`allowAnyHostWhenInsecure` when embedding).
That turns the check off, so a rebinding page could read the token again. Under
`--require-token` the check is off anyway: a rebinding page has no cookie for
the preview and cannot read the token.

## CORS

Every route answers with the configured policy. Pass an origin with
`--cors-origin` (repeatable); loopback origins are always allowed, so local
development needs no flag. A preflight is answered before the gate runs, since
it carries neither cookie nor token.

The policy names the calling origin rather than `*`. `Vary: Origin` is set on
every response under the mount path, including one whose origin is refused, so a
cached copy is never replayed to an origin that would have been allowed.

An origin takes the same shapes `--frame-ancestor` does, so the two flags accept
the same values. That includes one leading wildcard label,
`https://*.expo.dev`, which names deploy previews. The scheme and port still have
to match, and a wildcard covers subdomains only, never the bare host.

Naming an origin here also lets it open the control socket, which runs typed
actions on the host, so it grants more than read access. Loopback is the
exception: it may read the preview without a flag, but it may not open the
control socket unless it is named.

A gated request still answers 401 with the CORS headers attached, so the browser
can read the status rather than reporting an opaque network error.

## Framing

Every gated HTML response carries `Content-Security-Policy: frame-ancestors`,
naming `'self'` plus any origins passed with `--frame-ancestor`. That covers the
proxied DevTools frontend as well as the preview page, since both sit behind the
same cookie.

A value may be a plain origin, `https://expo.dev`, or carry one leading wildcard
label, `https://*.expo.dev`, which is useful for naming deploy previews. A bare
`https://*` is refused, as is a wildcard over a single-label host such as
`https://*.com`, and anything that is not an origin. A registry suffix still
passes: `https://*.github.io` and `https://*.co.uk` would hand framing to every
site hosted there, so a wildcard is only as narrow as the host you name. Who may
frame is the caller's decision; the server only refuses shapes that widen the
policy beyond that.

## WebSockets

With `--require-token`, all of these need the token, but not identically.
`/exec-ws` also checks the `Origin` a browser sends: it accepts the preview's
own origin and any origin named by `--cors-origin`, and closes anything else
even with a valid token. Loopback is not implicit here. The HID and CDP sockets
do not check the `Origin` for a bearer token or a token subprotocol, so any
origin holding the token can drive them. The access cookie passes only on a
same-origin request. `frame-ancestors` does not constrain a WebSocket.

Without `--require-token`, the HID and CDP sockets need neither the token nor an
allowed `Origin`. Only the `Host` check in [Allowed hosts](#allowed-hosts)
applies. `/exec-ws` still checks the `Origin` and needs the token.

| Path                        | Purpose                                                      |
| --------------------------- | ------------------------------------------------------------ |
| `{helper}/ws`               | HID input. Pointer and key events, and Paste, to the device. |
| `/exec-ws`                  | Scoped simulator actions. Request and response frames.       |
| `/devtools/page/{targetId}` | CDP bridge to an inspectable WebKit target.                  |

`{helper}` is the helper proxy prefix under the mount point. The target ids for
the DevTools bridge come from `GET /devtools`, which returns a
`webSocketDebuggerUrl` per target.

### CLI input admission

Helpers advertise `inputAdmission: true` in their state record and send the
single-byte `0x83` frame after reserving an input slot. The CLI's short input
commands wait for that frame before sending. A full pool closes with `1013`,
which fails the command even if the refusal arrives after the transport opens.
A connection that never admits input fails after ten seconds. Older helpers
without the state flag retain their open-based behavior [observed:
`src/socket/cli-input.ts`, `src/index.ts`, `src/state.ts`].

The CDP bridge forwards frames verbatim in both directions. The token
subprotocol is not forwarded upstream, so the credential stops at serve-sim.

### Software keyboard requests

HID tag `0x0c` toggles the software keyboard; tag `0x0d` requests a boolean
`visible` state. Missing or non-boolean visibility values are ignored. Manual
toggles and visibility requests share one queue in arrival order; adjacent
visibility requests may coalesce. Their handlers stay in flight through the
queued native work, so the existing 1,024-message per-socket admission limit
also counts pending keyboard requests. A device-wide limit of 1,024 pending
viewer keyboard messages includes disconnected viewers and coalesced visibility
requests; overflow closes the requesting socket with `1013` without queueing
another request. Each message releases its slot when its associated queue entry
completes or is discarded, so a later slow operation does not retain completed
messages' admission slots [observed: `attachHidSocket`,
`handleHidMessage`, and `queueSoftwareKeyboardSync` in `src/device-session.ts`].

Accepted manual toggles survive viewer disconnect. Disconnect restores a
keyboard that serve-sim automatically hid; it does not undo a manual toggle
[observed: `detachHidSocket` and `drainSoftwareKeyboardSync` in
`src/device-session.ts`].

### Rotation readback

The helper HID socket accepts a `0x07` frame carrying `{ orientation }`.
New observed-pose helpers also accept an optional cardinal `deviceOrientation`
(`portrait`, `pud`, `landscape-left`, `landscape-right`) on that frame. On a Duo
advertising `supportsPhysicalOrientation: true`, this uses native physical control,
independent of the active panel's mounting, and records that pose as the
config's `physicalOrientation`, so Table Mode eligibility stays known. A rotation
clears the named pose and Table Mode either way; a legacy panel-relative rotation
leaves `physicalOrientation` unknown. Invalid or unsupported physical values
are refused without running the legacy alternative. The command shares the existing
hinge/input serial queue and send-as-answer behavior. Older packets retain their
panel-relative semantics [observed: `src/device-session.ts` case `0x07`].
Successful native delivery does not mean that the foreground app accepted the
requested interface orientation. For regular devices, config `orientation`
starts from native screen readback, then retains the last successfully delivered
request as device framing. A portrait-only app such as Home therefore does not
turn the frame back. Later native interface-orientation changes, including ones
from Simulator.app, do not replace that framing; another helper rotation request
does, or a new session seeds it again from native readback. This also works with
older native APIs without orientation metadata. Native dimensions, screen routing
and recording metadata still come from capture readback
[observed: `src/device-session.ts` case `0x07` and `readScreenFromNative`, `Sources/SimNative/FrameCapture.swift`].

Foldable devices retain native interface-orientation readback because their
physical framing is controlled separately by the Duo view. That remains true
when hinge capability discovery completes after an early rotation request
[observed: `src/device-session.ts` `readScreenFromNative`, `src/client/client.tsx` `rotateDevice`].

New native state snapshots also expose `screenOrientation` and
`deviceOrientation` in screen config. The first is the observed CoreSimulator
interface orientation; the second is the independent physical pose from the
native state stream, using the existing physical names (`portrait`, `pud`,
`landscape-left`, `landscape-right`, `faceup`, `facedown`). Unknown values are
null. The legacy `orientation` field retains the requested-framing policy above
for older clients; new consumers must not treat it as a native observation.
Older addons without the snapshot marker omit the new fields.
[observed: `src/device-session.ts`, `src/native.ts`,
`Sources/SimNative/CoreDeviceState.swift`]

Persistent ordinary iOS sessions with one integrated display observe the same
deduplicated native state stream as Duo. The startup profile/runtime snapshot
gates this capability before subscribing; unknown profiles and ordinary tvOS,
watchOS, or other runtimes do not start this pose observer. Temporary screenshot sessions skip pose observation; a persistent
consumer retaining one starts observation once. Screen orientation changes are
broadcast independently of the legacy requested framing, even if dimensions and
physical pose stay unchanged. This adds no per-screenshot pose query.
[observed: `src/device-session.ts` `observeDeviceState`, `retainDeviceSession`,
`readScreenFromNative`; `Sources/SimNative/CaptureEngine.swift`]

HubClient opts confirmed ordinary devices into those observations. The controls
follow physical pose, while video and input use the interface-to-physical
rotation. Frame dimensions follow physical pose even for portrait-only apps;
unknown observations do not reuse the legacy requested pose for framing. While
the physical pose is unknown (null), the controls use the legacy `orientation`
readback, Rotate order and commands, so Rotate still advances. Home gestures
follow the interface edge and retain that edge through release. Duo and older
helpers keep their existing geometry.
[observed: `packages/@expo/hub-client/src/orientation.ts`, `screen-config.ts`,
`useIosDevice.ts`]

The standalone preview advances Rotate from requested poses, so rapid clicks or
an app-declined pose do not repeat the same request. It ignores mismatched
orientation readback for up to 1,500 ms after the latest request; its
acknowledgement releases that protection early. The displayed screen remains
server-owned [observed: `src/client/simulator/rotation-cursor.ts`].

HubClient treats Rotate as a choice of the next pose after the one it shows, the
same choice `setOrientation` makes, so `client.orientation` follows a click at
once. Choices go out one at a time and the newest one wins, so a click that
waits in the input queue behind another one replaces any later queued click.
The send is the answer: a choice shows until readback that arrives after the
send reports that pose, or until 1,500 ms have passed. A malformed readback is
ignored. A choice that the input queue has not sent within its 1,500 ms age
limit fails with `orientationError`
[observed: `packages/@expo/hub-client/src/useDeviceOrientation.ts` and `useIosDevice.ts`].
Helpers advertising `inputAdmission` must send `0x83` or a valid `0x82` screen
config before HubClient sends input. Legacy helpers retain send-on-open
compatibility. Browser submission does not prove native delivery or app
acceptance [observed: `packages/@expo/hub-client/src/ws-send-queue.ts`].

### Printable key characters

The HID key frame (`0x06`) accepts a physical `usage` with `type: "down" | "up"`, plus optional `key` and legacy `shifted` metadata. A single-character keydown can name the browser-layout character. For a non-hinge Simulator with the hardware keyboard off, the helper uses software-keyboard typing when the character is shifted or differs from that physical US key. Matching unshifted US keys, shortcuts without character metadata, and key releases retain HID handling. After hardware-keyboard-off setup, software-character input waits for the guest keyboard to become visible within a three-second window. That check does not press a key; the character attempt runs once, and disconnect or generation change cancels it. A slow native visibility read releases the input turn by the deadline (or within a 25 ms ownership check after disconnect). Readiness uses a read-only native keyboard scan, stopping after two known keyboard identifiers with a 250 ms total traversal/XPC budget; it does not serialize the full UI tree. Only one readiness read can remain in flight, and a new hardware-keyboard setup cannot reuse an earlier setup's result. Characters use HID fallback if the window expires while a read remains pending; its late result cannot type a character. Matching US HID keys skip this wait. A software-typed key suppresses its matching physical release; unavailable software characters and other device modes keep the existing HID fallback [observed: `src/device-session.ts`, key frame routing; `src/text-to-keys.ts`, `US_KEYBOARD_MAP`].

### Raw HID close contract

The raw HID adapter releases session capacity exactly once, stops its heartbeat,
and discards buffered and subsequent input before ending the transport. It
queues the close frame through `socket.end(...)`, allowing previously queued
output and the close code/reason to flush instead of destroying TCP immediately
[observed: `src/socket/server-input.ts`, `rawHidSocket`].

If TCP has not closed, an unreferenced timer schedules destruction after
1,000 ms; actual TCP close cancels that timer. This is bounded best-effort
cleanup, not a guarantee that the peer receives the frame or that a busy event
loop runs the timer at an exact deadline [observed: `rawHidSocket.shutdown`
and its socket `close` listener]. The close-delivery tests cover immediate
capacity release, idempotent close, discarded input, cleanup of an unresponsive
peer, and receipt of the 1013 refusal code/reason over a real Node socket with
concurrent input [observed: `src/__tests__/raw-hid-socket.test.ts`].

### Launching an installed app

An authenticated `/exec-ws` client can launch an installed app with
`{id, action: "app.launch", params: {udid, bundleId, launchArgs?, openUrl?, restart?}}`.
Use a Simulator UDID. The action restarts the app with the supplied arguments,
preserves the session's active capabilities, then pre-approves and opens the
optional deep link. `restart: false` skips the stop, for a caller that knows the
app is not running, such as right after installation. An app that is already
running then keeps its process and its previous arguments. If a `simctl` call
times out, the action runs the whole launch once more; other failures and a
second timeout fail it. Pre-approval is best effort. Launch arguments are limited to 256 arguments of 8,192 characters each
and 128 KiB total UTF-8 bytes, including terminators. The action replies with
`{id, stdout, stderr, exitCode}`; invalid parameters and unsupported actions
reply with `{id, error}`. Installation stays a separate operation. Setup finishes
before the app stops. If the stop or the launch fails, the action restores the
previous app target, launch settings, and capability environment. The deep link
opens after the app is running, so a failed `openUrl` keeps the new launch.

### App controls

- `app.stop`: `{udid, bundleId}`. Terminates the app; returns an error if it
  cannot be terminated, including when it is already stopped.
- `app.openUrl`: `{udid, bundleId, url}`. Opens a deep link with best-effort
  custom-scheme pre-approval, without first restarting the app. To launch and open
  a link together, use `app.launch` with `openUrl`. URLs are limited to 8,192
  characters and cannot contain NUL.

Both actions require a specific Simulator UDID and use the authenticated
`/exec-ws` channel.

### App data files

- `app.container`: `{udid, bundleId, type?: "app" | "data"}`. Returns the
  container path. The default remains `"app"`; select `"data"` for writable app storage.
- `app.file.list`: `{udid, bundleId, relativePath?}`. Returns a JSON array of
  entry names and types. Omit the path for the container root. Limited to 1000 entries.
- `app.file.read`: `{udid, bundleId, relativePath}`. Returns file bytes as base64,
  limited to 10 MiB per regular file.
- `app.file.remove`: `{udid, bundleId, relativePath}`. Deletes one regular file,
  never a directory.

These API actions use the authenticated `/exec-ws` channel and require a specific
Simulator UDID. Paths are relative to the selected app's **data** container;
traversal and symlinks encountered during path checks, including in the container
root or its ancestors, are refused. Keep the app
stopped and prevent other tools from changing its directories during an operation.
Requests are serialized with app controls on the same device; another device can
proceed independently. The preview UI has no storage editor. These actions are
currently iOS Simulator only; serve-emu does not expose equivalent file actions.
Android parity remains outside this serve-sim rollout.

### Installing a simulator app

`app.install` accepts a simulator `.app` bundle on the host or a gzip tar archive
containing exactly one outer `.app` bundle. EAS `.tar.gz`/`.tgz` artifacts and
extensionless staged gzip uploads are supported. The catalog advertises
`uploadArchive: "tar.gz"`; clients can use it to package a local `.app` directory
before uploading. Device `.ipa` builds and `.zip` archives are refused with an
actionable Simulator-build error before installation. Regular files without a
gzip header are also refused, including extensionless staged ZIP uploads.

The preview classifies `.tar.gz` and `.tgz` files as app drops, streams them through
`upload.append`, calls `app.install`, and removes the staged source on success or
failure. Device `.ipa`/`.zip` drops are rejected before upload.

The preview also accepts dropped `.app` directories when the browser exposes
filesystem entries. It walks every directory batch before streaming a gzip tar
through the same upload/install path. Only one folder is packed at a time per
preview; ordinary file drops can proceed independently. Paths, entry count and
uncompressed bytes share the host limits; the compressed upload is capped at
500 MiB. Browser files expose no POSIX modes, so packing grants owner execution
to Mach-O binaries and shebang scripts, with other files owner-readable/writable
and directories owner-only. Browser drops cannot preserve symlink metadata or
arbitrary executable modes; use an archive when those matter or a folder cannot
be read [observed: `app-drop-folder.ts`, `use-media-drop.ts`, `drop.ts`].

The preparation worker uses `multitars` after a bounded TAR-header gate. The gate
rejects special entries that the parser would otherwise skip and caps individual
PAX/GNU metadata records at 1 MiB before buffering them. Ambiguous numeric fields
and malformed PAX records are refused so the gate and parser share record boundaries. Header accounting follows
PAX size overrides, counts metadata headers toward the entry limit, and bounds the
expanded stream including padding. Gzip is drained through its trailer before
installation. Archive fixture generation uses a separate test-only `tar` dependency
[observed: `app-archive-headers.ts`, `app-install-worker.ts`, `app-install.test.ts`].

The pinned `multitars` patch reads only the payload size from PAX and GNU metadata
headers. Their own modes and USTAR prefixes must not leak into the following file;
explicit PAX values still apply. This preserves executable bits in node-tar archives
and file paths in macOS tar archives. [observed: `patches/multitars@1.0.2.patch`,
`app-archive-security.test.ts`]

Archives extract into a private directory under the server's upload folder, preserving executable bits.
Traversal, external links and special files are refused. Expanded contents are
limited to 2 GiB and 100,000 entries. Install preparation runs in a killable CLI
child, including source inspection, so a FIFO cannot block the serving process's
filesystem pool. Installs are serialized and share one action deadline across
queueing, preparation and installation. The parent waits for preparation to exit
before removing temporary contents in a cleanup child, using the remaining action
budget with at most ten additional seconds after the action deadline. Cleanup
failures retain the original error and add a cleanup warning. A failed cleanup retains the same extraction path;
preparation refuses to extract another tree into it. Upload pruning reclaims dead-server folders,
including abandoned extraction trees, and exempts live extractions from age pruning until their deadline.

Links are resolved against exact entry metadata as a complete graph before creation, independently of archive
order. All parent directories are created before any links, so case or Unicode aliases cannot redirect
later writes. Entries through link paths and conflicting entries are rejected.
Directories remain owner-only, and executable owner bits are preserved. The
uploaded source remains until the client removes it with `upload.remove`.

App installation snapshots staged archive sources before waiting for extraction
or simctl. Snapshot bytes are bounded to 2 GiB per process in addition to the
upload staging ceiling; source removal/reset is blocked only while copying.
Private snapshots are removed after success or failure and live under the server-owned
upload folder, where dead-server pruning reclaims abandoned copies. They use a reserved
private prefix encoding the action deadline and do not expire by age before that
deadline, so long installs outlive ordinary upload retention without losing their source.
After the deadline, ordinary age pruning applies even if the owner's PID has been
reused by another process.
Cleanup makes copied directories owner-writable without following links. A cleanup
failure preserves the consumer result or original error, retains the on-disk byte
reservation, and must be retried successfully before another snapshot is accepted.
`upload.remove` also removes staged directories, including read-only bundles
[observed: `removeUploadTreeAsync`, `removeSnapshotAsync` in `upload-store.ts`].

Copying regular files and app directories shares the original action deadline.
Staged app directories accept relative links that remain inside the bundle; absolute
links, escaping link chains and cycles are rejected before copying. Targets must
use exact measured entry names, so filesystem case or Unicode aliases cannot hide
a link. Link validation
uses the measured directory metadata, so it never follows a link into the host filesystem.

### Uploading an app fixture

`app.file.upload`: `{udid, bundleId, uploadId, relativePath, overwrite?}` copies a
completed staged upload into the app's data container, creating parent directories.
It returns JSON with `relativePath` and the copied byte count. Writes are atomic
and refuse existing files unless `overwrite: true`. Files are limited to 10 MiB;
staged uploads remain available until `upload.remove` or staging cleanup.
Within a server, staging resets, pruning and removals wait while a copy reads its
source bytes. Each server process stages uploads in its own folder, so an upload ID
names only uploads sent to that server. Send `upload.append` and `app.file.upload`
to the same server. The staging size limit counts the folders of all servers; two
servers that upload at the same time can each pass it by one chunk. Each
upload chunk removes the folders of servers that exited, and uploads older than six
hours in any folder. A copy that already opened its source still reads all of it.

Send requests sequentially: `app.stop` → `upload.append` → `app.file.upload` →
`app.launch`, then `upload.remove` when the staged source is no longer needed.
Finish all chunks before copying, and keep the app stopped until all related
files are in place. Atomicity applies to each file, not a multi-file transaction.

For example, seed `Documents/session.json` or an app-compatible SQLite database.
The app must understand the format. For SQLite, stop the app and use a consistent
checkpointed snapshot, or restore the matching database and WAL files together.
These actions copy bytes; they do not translate JSON into AsyncStorage, import
Keychain entries, create backend sessions, or execute uploaded JavaScript.

### Action coverage

Every serve-sim command or capability that makes sense for users to interact with
must also be available as a host action on `/exec-ws`. Add or update the action
alongside the command or capability so action clients can use the same controls
[confirmed: Gabe Debes, 2026-10-15].

### Input actions

- `tap`: `{udid, x, y}`, with normalized coordinates from 0 to 1.
- `gesture`: `{udid, events}`, a complete sequence of 2–256 touch events. Each
  event has `type`, normalized `x` and `y`, optional `edge` (0–4), and optional
  `delayMs` (0–1000) before that event. Start with `begin`, finish with `end`, and
  use only `move` between them. Omitted delays default to 40 ms before every event
  after the first; explicit zero is allowed. Total delay, including defaults, is
  limited to 30 seconds.
- `type`: `{udid, text}`, up to 4096 US-keyboard ASCII characters, including
  newline and tab. Leading dashes are passed literally; CRLF and lone carriage
  returns are normalized to a single newline before typing.

These actions use the existing CLI input paths. `serve-sim gesture` accepts the
event array as its JSON argument and keeps one admitted connection for the whole
sequence, then waits for the input-completion barrier before reporting success.
The legacy single-event JSON argument remains supported; separate single-event
calls cannot form a drag because disconnect releases that connection's touch.
Tap and typing also wait for an input-completion barrier; a disconnect or failed
barrier reports failure instead of success for input still waiting in the queue.

### Simulator settings and device actions

Each simulator setting in the sidebar has a read action and a write action on
`/exec-ws`: `<setting>.get` with `{udid}` and `<setting>.set` with `{udid, value}`,
for `hardwareKeyboard`, `reduceMotion`, `increaseContrast`, `reduceTransparency`,
`voiceover`, `liquidGlass`, `colorFilter`, `textSize`, `showBorders`, `timeZone` and `clock`. Values are
the canonical values of `serve-sim ui` (`UI_OPTIONS` in `src/ui-settings.ts`),
plus `increment` and `decrement` for `textSize`; aliases are refused. `timeZone` takes what
`serve-sim ui time-zone` takes, its aliases and any letter case included: `host`, `UTC`, or an
IANA name such as `Europe/Berlin` that the Mac's tz database has; ICU also accepts
legacy IDs such as `BST` and `SystemV/EST5`, which are refused. The name ICU resolves it to is
set, because the canonical name depends on the ICU version. While a session owns the device, running
apps switch to the new zone at once; the status bar clock keeps the old zone until a
`springboard.restart` host action. A simulator booted with `SIMCTL_CHILD_TZ` keeps that zone
while launchd has no `TZ`: `timeZone.get` reports it, and `timeZone.set` to `host` is refused with
a message that names it, because only a reboot without `SIMCTL_CHILD_TZ` clears it. Another zone
can still be set.
A device name passed to the time-zone CLI must identify one booted Simulator. Zone writes to
one Simulator use a per-UDID macOS file lock shared across serve-sim state directories.
The kernel releases the lock when the writer exits. Contention retries nonblocking attempts
every 250 ms against a monotonic deadline. A competing writer waits up to 30 s for the lock,
then asks the caller to try again [observed: `src/time-zone-lock.ts`,
`withTimeZoneLock`; `src/time-zone.ts`, `TIME_ZONE_LOCK_WAIT_MS`].
When simctl cannot read the boot `TZ`, `host` puts the earlier zone back and fails. When a failed
write cannot put launchd's `TZ` back either, the error names both failures and the simulator may
keep the new zone, so the status bar clock counts as stale, as after a change.
`timeZone.set` has its own execution deadline of 660 s, or the configured action deadline when
that is longer. A zone write, its rollback included, can take 630 s: 30 s for the zone lock,
90 s for the device lock, up to 14 simctl spawns of 30 s each, 15 s to check the boot
identity when a clock record is present and, on a Simulator with resident egress, up to five
resident egress boot checks of 15 s each. The other 30 s is for the CLI to start. A kill before
the rollback would leave launchd's `TZ` changed
[observed: `src/time-zone.ts`, `TIME_ZONE_WRITE_TIMEOUT_MS`, `RESIDENT_BOOT_CHECKS_MS`].
`clock` takes what `serve-sim ui clock` takes,
its aliases included: `host`, or a date and time. Without a zone (`2030-01-01T09:00`) it is in
the simulator's zone; with `Z` or an offset it is absolute. Either way, a fraction of a second is
dropped. It needs a session that owns the device. A time without a zone waits for a zone write
to the same simulator to finish, so it is read in the zone that write leaves, not one it puts
back. Like a queued zone write, it waits at most 30 s; if that write still runs, it fails and says
to try again when that write finishes. Clock writes to one simulator run one at a time, and one
that comes while another one runs waits at most 30 s for the same kind of macOS lock
[observed: `src/clock.ts`, `CLOCK_LOCK_WAIT_MS`]. A new time keeps a clock record the session
already holds, even one another serve-sim install made, and only writes the offset, so apps never
show the Mac's time in between. It keeps the record for the current Simulator boot while
launchd hands apps the loader's config. A fresh explicit write registers the new boot after a
reboot. Setting the clock requires a session whose loader supplies the clock hooks. Upgrade and
restart an older owning session, then relaunch its apps. On a Simulator with resident egress,
apps load the loader copy pinned at enrollment instead; when that copy is older, only a cold
start with a fresh egress enrollment replaces it. `clock.set` has its own execution deadline of 620 s, or the
configured action deadline when that is longer. A clock write, its rollback included, can take
590 s: 30 s for the zone lock, two zone reads of 30 s, four `date` spawns of 5 s, 30 s for the
clock lock, 90 s for the device lock, two config reads and three boot-identity reads of 15 s
each, up to seven simctl spawns of 30 s and, on a Simulator with resident egress, up to five
resident egress boot checks of 15 s each. The other 30 s is for the CLI to start. A kill before the
rollback would leave the new offset or launchd's insert changed
[observed: `src/clock.ts`, `CLOCK_WRITE_TIMEOUT_MS`]. `clock.get` reports
the shifted time now as the simulator's wall time with its offset, such as `2030-01-01T09:00:12+09:00`. A session that
ends without its teardown leaves the clock image in the loader's config, so apps keep the time
and `clock.get` reports it; setting `host` gives them the Mac's time. A reboot or shutdown clears
the config from launchd, so after one `clock.get` reports `host`.
`settings.status` returns every setting as JSON, plus read-only metadata that is not a setting
and has no `.get` or `.set` action: `host-time-zone`, the Mac's IANA zone, which the `host` time
zone resolves to; `clock-host-time`, an unshifted wall-time sample in the Simulator's selected
zone with the Mac's offset, or `unsupported` if it cannot be sampled; and
`springboard-time-zone-stale`, `yes` while SpringBoard still runs with the
zone it had before a change, so its status bar clock shows that zone, and `no` otherwise. A
SpringBoard restart from anywhere, such as that host action or a reboot, ends it. When
SpringBoard's pid could not be read before a change, a reboot does not end it, but that host
action does.
The sidebar uses `clock-host-time` to seed a Host default date picker without using the
browser's possibly older zone rules. Clock and zone readbacks carry that sample together with
the clock; edits still send local fields for the selected date
[observed: `src/ui-settings.ts`, `getUiStatus`; `src/client/components/simulator-settings-tool.tsx`].
The clock editor is disabled during a zone write and cancels an old-zone edit when the selected
zone changes, including a change read from another client. A clock poll within the same zone
keeps the draft. Moving focus through the warning and reset stays inside the editor; leaving
the editor or pressing Enter commits the draft, while reset and Escape discard it
[observed: `src/client/components/simulator-settings-tool.tsx`].

- `softwareKeyboard.toggle`: `{udid}`. Shows or hides the on-screen keyboard, like ⌘K.
- `memoryWarning`: `{udid}`. Sends a memory warning to the device.
- `caDebug.set`: `{udid, option, value}`. `option` is a name from `src/ca-debug.ts`;
  `value` is `on` or `off`.
- `hinge.get`: `{udid}`. Reads hinge state as JSON. New helpers advertise
  `supportsHingeStateReadback` and answer binary request `0x13` with `0x93`:
  `{ok, state?, error?}`. The read takes its turn in the hinge queue and uses
  native eligibility, which reconciles acknowledged controls with newer source
  samples. `tableMode` remains the acknowledged persistent setting;
  `tableModeActive` reports native tabletop activity separately. Older helpers
  retain their config-based fallback. Unknown native pose fields stay unknown.
- `hinge.set`: `{udid, value}`. `value` is `fold`, `half`, `unfold` or an angle from
  0 to 180.
- `permissions.list`: `{udid, bundleId?}`. Returns the app permissions as JSON.

Each action runs the matching `serve-sim` CLI command as a child process and replies
with `{id, stdout, stderr, exitCode}`. `softwareKeyboard.toggle`, `memoryWarning`
and `caDebug.set` send an input message and do not wait for the device to confirm it.

`serve-sim software-keyboard -d <device>` accepts a UDID or simulator name and
requires an existing serve-sim server. After a literal state lookup, it matches
names case-insensitively across runtimes and selects the unique live stream.
Multiple live matches fail before connecting and list their UDIDs for explicit
selection with `--device`. The selected record's WebSocket URL, token and
admission flag stay unchanged, including for legacy helpers [observed:
`resolveDeviceMatches` in `src/device.ts`, `readDeviceState` and
`softwareKeyboard` in `src/index.ts`].

The CLI tap, gesture, button, rotate, CA debug and memory-warning senders reuse
this live-name selection and input admission path [observed: `sendHelperMessage`
and its callers in `src/index.ts`].

### Clipboard actions

`clipboard.read` and `clipboard.copy` take `{udid}` and return JSON in `stdout`
as `{text, cleanupWarning?}`. Read returns the existing pasteboard; Copy sends
Command+C to the current selection and waits for new text. `clipboard.write`
takes `{udid, text}` without pasting. `clipboard.paste` takes `{udid, text?}`:
omitting text pastes the existing simulator clipboard, while `""` writes and
pastes an empty string. Write and Paste return `{ok: true, cleanupWarning?}`.
These are in-process actions under the usual `/exec-ws` token and Origin policy.

The UDID must identify one simulator and is normalized to uppercase. Text is
limited to 4 MiB of UTF-8; the 4 MiB `/exec-ws` message limit also includes the
JSON envelope and escaping. Copy and Paste start the device input session if
needed, wait for capture readiness, and share the viewer input queue and
pasteboard lock. A session created before its viewer uses the owning middleware's
configured transport and encoder settings; action parameters cannot supply those
settings [observed: `src/middleware.ts`, `src/socket/server-control.ts`,
`src/host-actions.ts`]. Errors return a nonzero `exitCode` and explanatory `stderr`,
including any key cleanup warning. See [LLP 0010](0010-serve-sim-clipboard.explainer.md).

### Microphone actions

`mic.enable` and `mic.switch` take `{udid, source}`. `source` is `silence`, `file`
or `stream`. A `file` source also takes `target`, the path of a staged upload, and an
optional boolean `loop`. The microphone of the host is not a source. `mic.play`,
`mic.status` and `mic.disable` take `{udid}`. `mic.play` starts the selected file
from its first frame.

Each action runs the matching `serve-sim mic` command and returns one JSON object
in `stdout`:

- `mic.enable`: `{udid, enabled: true, source, arg, loop, helperRelaunched}`. A
  `file` source adds `playbackState` and `connected` when the helper reports them
  for that file.
- `mic.switch` and `mic.play`: the state of the helper after the change, as in
  `mic.status`, with `ok: true`.
- `mic.status`: `{udid, alive}`. For a live helper it also has `source`,
  `playbackState` (`idle`, `armed`, `playing` or `ended`), `connected`, `arg`,
  `loop`, `writeFrame`, `hookHealth` (without `lastHookPid`), `protocol` and
  `helperRevision`. It has `hookHealthError` when the hooks in the apps did not
  bind, `playbackError` when the file stopped before its end, and `error` when the
  helper did not answer.
- `mic.disable`: `{udid, stopped: true, enabled: false, present}`. `present` is
  true while a session keeps the microphone armed.

`GET /helper/<udid>/mic/status` returns the object of `mic.status` with status 200
and `Cache-Control: no-store`. It starts no capture session. The UDID must have the
form of a simulator UDID, in upper or lower case; the reply has it as the client
wrote it. The `udid` of an action reply also has the client's spelling when the
request named the UDID, and the UDID that serve-sim found for a device name.
Another form gives 400 `{error: "invalid_device"}`, another method gives 405, and a
failed read gives 500 `{udid, alive: false, error}`. The route has the same token
gate, CORS policy and single-device policy as the other `/helper/<udid>` routes.

These replies are for a remote viewer, so they are not the output of the CLI on
the host. `arg` is the whole path only for a staged upload, and the file name for
every other file. No reply has a process ID of the host or a directory of the host
in its text, and a failed action returns `stderr` without directories of the host.
No reply has `streamSelection`, the token of a stream selection: it stays in
serve-sim.
[LLP 0026](0026-device-audio-input.decision.md#ios-cli-host-actions-and-status)
has the list of fields and the reason for each rule.

After a `mic.enable` or `mic.switch` to `stream`, the socket that sent the action
sends the audio of the browser's microphone on `/exec-ws` as binary frames: opcode
3 for audio and opcode 4 to stop. The server sends `{micStopped: <udid>}` when that
socket does not have the feed of the device. `mic.disable` also works for a
simulator that is shut down, and takes the name `Booted` as a device name before
it takes it as the alias. [LLP 0026](0026-device-audio-input.decision.md#ios-browser-microphone-transport)
has the frame layout and the rules.

The preview's Microphone tool sends these actions. It sends `mic.enable` and
`mic.switch` only after a change that the viewer made in the panel, never after a
status read. [LLP 0026](0026-device-audio-input.decision.md#ios-browser-microphone-capture-and-microphone-tool)
has the rules of the tool and of the browser's capture.

### Action catalog

`actions.describe` with `{}` returns a JSON object that maps each action name to
the JSON Schema of its parameters (`z.toJSONSchema` with `io: "input"`). A client
reads it, so a new action needs no client change.
Each schema also carries these keys from `.meta()` in `src/host-actions.ts`:

- `description`: one sentence for a user.
- `args`: the order in which a client fills parameters from values given in
  order, for actions whose schema has several shapes. Other actions use the
  order of `properties`. The client fills `udid` itself, so `args` leaves it
  out and the client skips it in `properties`.
- `upload`: the parameter that takes a file. A client uploads a local file with
  `upload.append` and sends the staged path, or the upload ID when `uploadAs`
  is `"id"`. `uploadWhen` lists parameter values that must match first, for
  example `{source: "file"}`. `keepUpload: true` means the action keeps reading
  the file, so the client does not send `upload.remove` after a success.
- `output`: `"path"` when stdout is a file path on the host to read with
  `file.readBase64`, or `"base64"` when stdout is the file.

Patterns come from JavaScript regular expressions; some, such as the one in
`Argument`, need the `u` flag.

The catalog leaves out actions with `hidden: true`: `server.*`, `reveal`,
`home.watch`, `app.iconPath`, `camera.listWebcams`, `camera.stopWebcam`,
`screenshot.thumbnail`, `upload.*` and `actions.describe`. They still run when
called.

`screenshot.capture` takes `{udid, fileName?, display?, output?, automation?}` and makes a file name
when `fileName` is missing. `display` is a positive simctl screen ID. Known non-integrated ports are rejected
before capture unless the profile declares exactly one screen, as on tvOS; an
unknown profile leaves explicit selection available. A client
can capture a particular panel even when it is inactive. Without it, the action
borrows an existing device session or creates a temporary capture with the
middleware's trusted settings, then selects the native active display. Temporary
capture is closed after success or failure; existing streams remain open. If that display cannot be determined,
the action uses the sole declared screen, or the sole integrated panel when
other output ports are present, only when the installed device-type capability
profile proves that selection is unambiguous. Multi-panel and unknown profiles
fail with a retry message. Legacy iOS profiles that declare only
`ScreenDimensionsCapability` require a recognized phone/pad idiom and a fresh
`simctl io enumerate` result: every framebuffer port must have a known class,
exactly one must be integrated, and its default dimensions must match the
profile's main screen (allowing rotation). Its display adapter must also list
exactly one integrated connected screen with matching dimensions and a valid
numeric ID. Both fallback capture and explicit-ID validation use that ID. A present but malformed `displays` array cannot use
this legacy path. Public `display` parameters remain numeric. [observed:
`getScreenshotDisplayIdsAsync`]

Native error details stay in the host logs, rather
than reaching the client. An inactive
panel's screenshot may be black.

Captures write to a separate temporary file and publish it to the staged name
only after active-display validation succeeds. Publication and empty-reservation
cleanup share the reservation queue so a failed capture cannot delete a
concurrent successful publication. Failed captures remove their
temporary pixels and empty reservations, preserving an existing successful
screenshot of the same name. [observed: `captureScreenshotAsync`]

HTTP `POST /api/screenshot` also accepts an optional JSON body
`{ "automation": true }` (at most 1 KiB). Empty bodies or omitted/false automation
retain manual behavior. True requires the existing exec bearer token and skips
manual artifact publication and screenshot activity on success/failure. Invalid
JSON, unknown fields, and nonboolean values return 400 before capture; oversized
bodies return 413. Binary exec-ws delegates through this same HTTP contract.
[observed: `src/middleware.ts`, screenshot route and binary adapter]

Successful path-mode `screenshot.capture` replies add a `metadata` object beside
the existing `stdout` path, `stderr`, and `exitCode`. The object is
`{width, height, displayRotation}` and defaults to
`{width: 0, height: 0, displayRotation: null}`. Optional `screen` identifies a
two-panel device as `"inner"` or `"outer"`, matching recording metadata. It is
omitted on single-display devices and when unknown; numeric display IDs remain
internal to capture and input routing. [confirmed: Hirbod, ENG-28925, 2026-11-10]
Zero dimensions and null rotation mean unknown, not a zero-sized image.
Rotation names are `portrait`, `portrait-upside-down`, `landscape-left`, and
`landscape-right`. Unknown values retain these defaults; each capture source fills
known values together with its frame, as described below.
[confirmed: Gabe Debes, 2026-11-08; observed: `src/screenshot-metadata.ts`]

Native screenshot metadata is captured with the selected IOSurface: screen
orientation and optional panel name come from FrameCapture's maintained
surface/profile state. The panel name uses the same native resolver as recordings. Width and height come from ScreenshotEncoder's final
CGImage after its existing rotation. The snapshot travels with the PNG through
the native bridge and the existing serialized screenshot lifetime. Active-panel
retry replaces both pixels and metadata together. Older native helpers and
every simctl capture (explicit display, verified cold session, fallback) return
unknown defaults. Frame and pose state exist only while a device session runs,
so a cold capture has none to read without starting video. Metadata adds no
CoreDevice reads, PNG parsing, or file readback. [observed: `Sources/SimNative/FrameCapture.swift`,
`ScreenshotEncoder.swift`, `CaptureEngine.swift`; `src/device-session.ts`]

HTTP `/api/screenshot` retains its PNG body and returns the same metadata in
`X-Expo-Screenshot-Metadata`, exposed to allowed CORS callers. The binary exec-ws
frame layout is unchanged; binary replies carry the same metadata in a following
`{id, screenshotMetadata}` JSON frame (see the exec-ws binary screenshot paragraph).
serve-sim adds no PNG parsing, file readback,
sidecars, device queries, or opt-in environment variable for metadata.
[observed: `src/host-actions.ts`,
`src/middleware.ts`, `src/socket/server-control.ts`]

ServeEmu returns the same object in PNG headers and its existing base64 JSON
response. Both standalone and Hub-mounted routes use the same capture helper.
Like serve-sim, the rotation describes the captured frame. One display-rotation
read finishes before `adb screencap` starts and one starts after it ends.
`displayRotation` is filled only when both readings agree, match the PNG's
shape, and have no Hub rotation command between them, so a single turn around
the capture, including a 180-degree turn, leaves it null. A Hub rotation command
marks the reader before it turns the display; readings that overlap the command
are dropped, so a commanded pose is never reported as observed, and a failed
command leaves the cached reading stale. Two outside turns (for example from adb
or a test tool) that return to the starting pose between the readings are not
detected.
Each read is about 90 ms on an emulator. A newer reading also refreshes the
device-owned cache that `/api` uses.
Width and height come from the returned PNG's IHDR, after any requested resizing;
rotation is observed around the native capture before resizing. Panel identity
remains unknown and `screen` is omitted.
[confirmed: Gabe Debes, 2026-11-11; observed: `packages/serve-emu/packages/serve-emu/src/screenshot-response.ts`,
`display-orientation.ts`, `middleware.ts`, and `server.ts`]

HubClient returns recognized response metadata beside the screenshot Blob and
artifact outcome. Older servers omit the optional metadata. Invalid or oversized
metadata headers are ignored without losing the PNG; unknown extra fields are
not forwarded. Zero/null values remain unknown and must not become layout sizes.
[observed: `packages/@expo/hub-client/src/screenshot.ts`, `types.ts`]

Device Hub's authenticated mounts preserve the screenshot PNG, metadata header,
and CORS exposure from each backend. They pass the request body through
unchanged, so an `{"automation": true}` body reaches either backend. An
unauthenticated request is refused before reaching either backend. Hub adds no
separate screenshot state.
[observed: `packages/expo-device-hub/src/server/index.ts`, `serve-sim.ts`,
`serve-emu.ts`; `__tests__/fixtures/single-device-routes.fixture.ts`]

The optional `automation` flag defaults to `false`. Setting it to `true`
suppresses the screenshot activity event on both success and failure, so periodic
background thumbnails do not refresh the session's idle deadline. Omitted or
`false` preserves manual activity. `actions.describe` exposes the boolean field
so callers can check support before sending an automated capture.
[observed: `src/host-actions.ts`, `src/event-log.ts`]

The flag applies to both path and binary output. Binary dispatch carries it as
a JSON body into the same HTTP capture implementation. Automated captures
return PNG bytes without publishing a manual screenshot artifact; manual HTTP
screenshots still publish artifacts and record activity. [observed: `src/middleware.ts`]

Automated path captures skip the convenience Desktop copy and do not consume its
copy-count limit. They keep the existing staging behavior. Manual captures keep
their Desktop copy. The
caller owns reading and removing its uniquely named staged file; a client
timeout or closed exec socket does not cancel the host action, so it must wait
for completion or host shutdown before removing a file the action may still write.
[observed: `src/screenshot-store.ts`, `src/socket/server-control.ts`]

Native screenshot startup and active-display reads use the configured host-action
deadline. A timed-out one-shot releases its temporary session and stops native
startup without waiting for the hung start promise; late continuations cannot
restart it. Retained viewer sessions stay open. Teardown keeps pending recording promises
until their results are observed, preserving finalization errors. UDID case aliases share the same
registry entry. Screenshot profile lookup resolves the selected bundle from
simctl and reads its capability plist asynchronously, without scanning installed
bundles on the event loop. [observed: `withScreenshotDeviceSession`,
`DeviceSession.start`, `DeviceSession.close`, `getScreenshotDisplayIdsAsync`]

The HTTP `/api/screenshot` download follows the same native active-display
selection and three-attempt handoff bound as `screenshot.capture`, except for
verified cold-session direct capture, described next. Its optional
`display` query selects an explicit panel without starting native capture. It
defaults to native-resolution PNG and keeps the artifact headers. Native pixels
stay in memory through display validation and delivery; only simctl capture uses a temporary file,
which is cleaned up. The completed image response declares `Content-Length`,
without the host action's Desktop copy. Default HTTP captures share the same
one-shot session ownership. If native startup or display readback fails, an
installed device profile confirming exactly one display permits a
`simctl screenshot` fallback with that display ID. Unknown profiles and multi-display devices still
require native panel election. [observed: `simMiddleware` screenshot route,
`captureScreenshotPngAsync`, `getScreenshotDisplayIdsAsync`]

The HTTP `/api/screenshot` route can capture directly without starting native
video when no device session exists, the installed profile declares exactly one
integrated panel, and fresh runtime enumeration verifies it. The runtime must expose exactly one integrated
framebuffer with an IOSurface and one integrated connected screen. Its ID must
match the profile, and the default, IOSurface, and connected-screen dimensions
must match the profile panel, allowing rotation. Known `tvOut`, `carPlay`, and
`scene` auxiliary outputs do not require integrated-panel election; their runtime
IDs and types must match declared outputs. A multi-panel profile still requires
native active-display selection even when only one IOSurface exists. Unknown,
missing, conflicting, or unavailable evidence retains native selection and the
existing fallback. A sole declared virtual screen retains the strict single
runtime screen/framebuffer check, with matching declared and runtime types.
Duplicate selection fields reject the shortcut. Legacy direct capture accepts
the same known class-1 ports and TVOut/CarPlay
connected screens as the legacy fallback above, while requiring exactly one
integrated panel and an IOSurface with matching dimensions. Cold-session
verification gives profile listing, profile conversion, and runtime enumeration
separate two-second limits; this is not a shared verification deadline. Failed
or timed-out verification retains the native path. Host-action display
validation and native-failure fallback retain the simctl default timeout. Existing
sessions skip verification and reuse native capture. Sessions created during
verification also reuse native capture. Explicit display requests keep their
direct capture path. [observed:
`getSoleScreenshotDisplayIdAsync`, `captureScreenshotPngAsync`]

EAS workers start capture during initialization to record video, and direct simctl capture is meant for requests that arrive while no capture is running [confirmed: Gabe Debes, 2026-11-05]. Such hosts already have a session when they request a screenshot, so they keep native capture [observed: `peekDeviceSession` checks in `captureScreenshotPngAsync`]. Foreground preview startup creates each device's session after it publishes device state ([LLP 0011](0011-serve-sim-session-startup.explainer.md#startup-order)) [observed: `serve` in `src/index.ts`]. Embedded middleware has no startup session. Its helper stream, panel, WebRTC, recording and control routes, `/readyz`, HID `/ws`, clipboard copy and paste, and prepared-process adoption with a device each create one, so a screenshot requested before any of these can take the direct path. [observed: `serveHelperInProcess`, `attachHidInProcess`, `configureSession`, `simMiddleware` `/readyz` route, `runHostActionAsync`]

HTTP screenshot queries accept optional `maxWidth` (integer, 1–8192),
`format` (`png` or `jpeg`), and `quality` (integer, 1–100; JPEG default 80).
Width limiting preserves aspect ratio after rotation and never upscales.
Native capture snapshots the pixels before Core Image scales them and encodes
PNG; explicit-display, verified cold-session, and simctl fallback PNGs are resized after capture.
JPEG responses convert that PNG and use `Content-Type: image/jpeg`; PNG
responses use `image/png`. JPEG is lossy and does not preserve transparency.
Collected session artifacts remain PNG at the requested size, including for
JPEG responses. [observed: `ScreenshotImageOptions`, `ScreenshotEncoder`,
`captureScreenshotPngAsync`, `simMiddleware` screenshot route]

An authenticated exec-ws client can request
`{id, action: "screenshot.capture", params: {udid?, display?, output: "binary"}}`
to receive image bytes in one binary response, without staging or Desktop copies.
The same optional `maxWidth`, `format`, and `quality` fields belong in `params`;
omitting them preserves native-resolution PNG.
The first four bytes are the unsigned 32-bit request ID in network byte order;
the remaining bytes are the requested PNG or JPEG. IDs must be integers from
0 through 4294967295.
Directly after the binary frame, the server sends a JSON frame
`{id, screenshotMetadata}` for the same ID. `screenshotMetadata` is the value of the
HTTP `X-Expo-Screenshot-Metadata` header for the same request. Binary requests go
through the HTTP route, so simctl captures, including verified cold-session
capture, report unknown values as described above. When the header is missing or
unreadable, the frame reports the unknown values
`{width: 0, height: 0, displayRotation: null}`. Clients identify the frame by its
`screenshotMetadata` key. Successful replies to `{id, ui}` requests also have no
`exitCode`, `stdout` or `error`, so a client must not reuse an ID until the
metadata frame for it has arrived.
The binary frame comes first, so a client that does not know this frame has its
image before the metadata frame arrives.
`actions.describe` advertises the frame with
`screenshot.capture.properties.output.binaryMetadataFrame: true`; clients wait for
the frame only when that flag is present, because older servers do not send it.
[observed: `server-control.ts`, `screenshotMetadataFromHeaders`, `ScreenshotParams`]
Failures return the usual JSON `{id, error}` frame and no metadata frame.
Concurrent replies may arrive out of order. This request goes through the HTTP screenshot route, so it shares that route's display selection, including verified cold-session direct capture, its device restrictions, display validation, artifact persistence and error handling. It is also subject to the socket's eight-action admission limit. Device names resolve as for ordinary actions; the
single-device policy still applies. `fileName` is only supported in path mode.
`output` defaults to `"path"`, which still returns a staged path and rejects the
image options. Output selection is specific to the screenshot action. `actions.describe` advertises the supported
values in `screenshot.capture.properties.output.enum`; clients must check support
first, since older servers may ignore the parameter and return the path as JSON.
Binary output requires exec-ws; direct host-action execution rejects it rather
than silently staging a file. A CLI `--output binary` option can map to this
parameter; EAS CLI's path-based workflow does not switch automatically.
[observed: `server-control.ts`, `simMiddleware`, `describeHostActions`]

Capture errors return a generic message, except for the safe retry guidance
when the active display keeps changing. Private native-startup and simctl
diagnostics stay in host logs. The `display` query uses CoreSimulator IDs;
serve-emu's screenshot route has no equivalent query and retains its existing
device screenshot behavior. [observed: serve-sim and serve-emu `middleware.ts`]

## Android screenshot images

serve-emu's POST screenshot endpoint accepts the same `maxWidth`, `format=png`
or `format=jpeg`, and `quality` image controls described above. Validation runs
before capture. Its existing `format=base64` response remains JSON containing PNG,
and can also use `maxWidth`. Default requests preserve the original PNG bytes.
Resizing and JPEG conversion use Sharp on the host after `adb screencap`; session
artifacts remain PNG at the requested size. Binary responses declare
`Content-Length`. `Server-Timing` exposes capture, encode, artifact, and server
total durations; total includes response construction but excludes delivery [observed:
`packages/serve-emu/packages/serve-emu/src/screenshot-response.ts`, its server,
middleware, and inspection route callers].

serve-emu's POST screenshot endpoint also takes serve-sim's optional JSON body
`{"automation": true}` (at most 1 KiB). An empty body or `false` keeps the
manual behavior. Invalid JSON, a JSON value that is not an object, unknown
fields, and a non-boolean `automation` return 400; a larger body returns 413.
The router validates the body after authentication and origin checks, before
resolving or starting a device, and passes the parsed option to the app.
Standalone requests validate before the image options and capture too. An automated
capture returns the same image, metadata header, and timings, but it does not
save the session artifact, and `X-Expo-Screenshot-Artifact` (and the base64
JSON `artifact`) report `disabled`. serve-emu and the Hub record no screenshot
activity or events, so the artifact is the only thing an automated capture
skips. Unlike serve-sim, serve-emu does not ask for a separate token for
automation: when a session token is set, every route already requires it. The
EAS worker sets `EXPO_DEVICE_HUB_SCREENSHOT_DIRECTORY` for a session and uploads
the files saved there as session artifacts, so a periodic preview must not save
one. [observed: `packages/serve-emu/packages/serve-emu/src/middleware.ts`
`routeRequest`, `packages/serve-emu/packages/serve-emu/src/screenshot-response.ts`,
`packages/serve-emu/packages/serve-emu/src/screenshot-artifacts.ts`; no
screenshot event log in serve-emu or `packages/expo-device-hub/src/server`;
eas-cli `packages/build-tools/src/steps/utils/deviceSessionHost.ts` and
`deviceRunSessionScreenshots.ts`]

`GET /api/screenshot` is the capability probe. It returns
`{"ok": true, "options": ["automation", "maxWidth", "format", "quality"]}` with
`Cache-Control: no-store`, and it reads no device, so the router answers it
before it resolves or starts one. A client checks for `automation` in the
response before capturing because older servers can save an artifact for
an automated `POST`. serve-emu has no action catalog
like serve-sim's `actions.describe`, and `/api` starts a device session, so the
probe sits on the screenshot path itself. [observed: `packages/serve-emu/packages/serve-emu/src/middleware.ts`
`routeRequest`, `packages/serve-emu/packages/serve-emu/src/server.ts`,
`packages/serve-emu/packages/serve-emu/src/api/routes/inspection.ts`]

## CLI entry selection

The build selects the CLI entry used by mounted middleware: Node bundles use
sibling `serve-sim.js`, compiled executables use `process.execPath`, and source
execution uses `index.ts`. Middleware consumes that path without inspecting its
host's entry script or Bun virtual paths. The Node middleware and CLI must ship
as siblings. [observed: `build.ts`, `src/cli-path.ts`, `src/middleware.ts`]

Hub's vendored Node CLI retains a type-only `vendor/serve-sim/package.json`
with `type: module`, included in Hub's published files. This preserves its ESM
scope after other package metadata is removed, avoiding module-type warnings in
action stderr. [observed: `packages/expo-device-hub/scripts/vendor.ts`,
`packages/expo-device-hub/package.json`]

## App permissions

`permissions.set` keeps `{udid, action, service, bundleId}`, where action is
`grant`, `revoke` (denial), or `reset` (not determined). `permissions.resetAll`
resets each permission family. Failure may leave earlier families changed.
Within a host control server, permission requests for the same device/app run
in order, including reads. Losing the requesting socket does not cancel native
work; a reconnect read waits for the outstanding request before reporting state.
`permissions.list` retains `tcc`, `location`, and `notifications` and, for an
app-scoped read, adds `permissions: [{id, label, state}]` for the two browser UIs.
[observed: `src/host-actions.ts`, `src/permissions.ts`]

Notification writes and reads use BulletinBoard's running service; TCC writes use
its daemon with no-kill, with read-only SQLite status; location uses `simctl
privacy` and persisted locationd confirmation. These mechanisms have distinct
runtime availability and app-framework caching limits. The helper confirms its
service result; browser consumers must list authoritative state after writes.
[observed: `src/permissions.ts`; `Sources/SimPermissions/sim-permissions.m`]

[LLP 0003.000](0003.000-simulator-permissions.explainer.md) explains the native
services, denial/reset semantics, request ordering, browser readback, separate
persistence boundaries, production helper versus test fixture, packaging and
validation limits.

### Fresh notification initialization boundary

A service grant confirms authorization, not delivery readiness. A fresh app on iOS
27.1 could report authorized but fail local scheduling until it made its normal
notification request. Waiting, app relaunch and `pushSettings=63` did not fix that
case. No service-only initialization fix or remote APNs delivery is claimed.
The fresh pre-grant test makes the normal app request before checking delivery.
[observed: [local permission validation](https://github.com/expo/expo-device-hub/pull/447#issuecomment-6377205261);
`src/__tests__/permissions.e2e.test.ts`]

See [LLP 0003.000's initialization boundary](0003.000-simulator-permissions.explainer.md#fresh-notification-initialization-boundary)
for the observations, negative result and exact scope of the passing test.

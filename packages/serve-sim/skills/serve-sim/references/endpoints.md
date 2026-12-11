# HTTP and WebSocket endpoints reference

serve-sim captures each simulator in-process. The preview server exposes both
the UI routes and device-scoped helper routes; there is no separate Swift HTTP
server. Do not hardcode a port or helper prefix. Discover `url`, `streamUrl`,
and `wsUrl` with:

```sh
npx @expo/serve-sim --list -q
```

For a `streamUrl` ending in `/stream.mjpeg`, its helper base is the URL with
that suffix removed. A standalone server normally uses
`/helper/<udid>`; an embedded middleware may expose a direct helper URL.

## Device helper routes

| Method | Helper-relative path | Returns / accepts                                                                                          |
| ------ | -------------------- | ---------------------------------------------------------------------------------------------------------- |
| `GET`  | `/stream.mjpeg`      | `multipart/x-mixed-replace` MJPEG video. `?raw=1` changes the response type to `application/octet-stream`. |
| `GET`  | `/stream.avcc`       | Length-prefixed AVCC envelopes for the WebCodecs H.264 client.                                             |
| `GET`  | `/ws`                | Binary WebSocket carrying tagged JSON input and screen-config updates.                                     |
| `GET`  | `/config`            | `{width, height, orientation}` for the current display.                                                    |
| `GET`  | `/health`            | `{status: "ok"}`.                                                                                          |
| `GET`  | `/ax`                | Axe-compatible accessibility JSON.                                                                         |
| `GET`  | `/foreground`        | `{bundleId, pid}` for the frontmost app.                                                                   |
| `POST` | `/webrtc/offer`      | JSON WebRTC offer; returns a complete JSON answer after ICE gathering.                                     |
| `POST` | `/webrtc/close`      | `{sessionId}`; idempotently releases an active or pending WebRTC session.                                  |

The stream and signaling responses allow cross-origin access. WebRTC media uses
ICE directly; loading the preview through an HTTP tunnel does not tunnel media.
Configure TURN when viewers cannot reach direct or server-reflexive candidates.
WebRTC and HTTP streams can fan out to multiple viewers. WebRTC viewers share
one simulator capture source but use independent peer connections and encoders.

### Input messages

Each client-to-server WebSocket message is `[tag byte][UTF-8 JSON]`, except tag
`0x09`, which has no body.

| Tag    | Payload                                               |
| ------ | ----------------------------------------------------- |
| `0x03` | Touch: `{type: "begin"\|"move"\|"end", x, y, edge?}`. |
| `0x04` | Button: `{button}` or `{button, page, usage, phase}`. |
| `0x05` | Multi-touch: `{type, x1, y1, x2, y2}`.                |
| `0x06` | Keyboard: `{type: "down"\|"up", usage}`.              |
| `0x07` | Orientation: `{orientation}`.                         |
| `0x08` | CoreAnimation option: `{option, enabled}`.            |
| `0x09` | Memory warning; no JSON body.                         |
| `0x0a` | Digital Crown: `{delta}`.                             |
| `0x0b` | Scroll: `{dx, dy, x?, y?}`.                           |
| `0x0c` | Toggle software keyboard; no JSON body required.      |

The server-to-client tag `0x82` contains a JSON screen configuration. For
ordinary taps and commands, prefer the CLI over constructing protocol frames.

## Preview middleware routes

`simMiddleware()` defaults to `basePath: "/.sim"`; standalone `serve-sim`
mounts it at `/`. Prefix the paths below with that configured base.

| Method | Path                           | Returns / accepts                                                                                                                                                                                                                                                         |
| ------ | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/`                            | Preview HTML.                                                                                                                                                                                                                                                             |
| `GET`  | `/api`                         | Selected simulator state and browser endpoint configuration.                                                                                                                                                                                                              |
| `GET`  | `/api/events`                  | SSE stream of selected-device configuration changes.                                                                                                                                                                                                                      |
| `POST` | `/api/screenshot`              | Screenshot of the selected simulator. Optional `maxWidth` (1–8192 pixels, no upscaling), `format` (`png` or `jpeg`), and JPEG `quality` (1–100, default 80). Defaults to native-resolution PNG.                                                                           |
| `GET`  | `/api/event-log`               | Recent normalized simulator input events.                                                                                                                                                                                                                                 |
| `GET`  | `/api/event-log/events`        | SSE event-log updates.                                                                                                                                                                                                                                                    |
| `GET`  | `/logs`                        | Simulator console log (NDJSON). SSE by default, replaying the buffered backlog before live lines; JSON on `Accept: application/json` or `?snapshot`. The preview's Logs drawer polls the JSON form; the browser console dump is opt in with `?logs=1` on the preview URL. |
| `GET`  | `/crashes`                     | Crash reports for the device, with collection health. JSON by default; SSE on `Accept: text/event-stream`, which the preview reads over the control socket.                                                                                                               |
| `GET`  | `/crashes/<id>`                | One crash record, one of its occurrences, and that occurrence's full `.ips`.                                                                                                                                                                                              |
| `GET`  | `/ax`                          | SSE accessibility snapshots.                                                                                                                                                                                                                                              |
| `POST` | `/exec`                        | Host command execution; requires JSON, same-origin checks, and bearer token.                                                                                                                                                                                              |
| `GET`  | `/appstate`                    | Frontmost-app event stream.                                                                                                                                                                                                                                               |
| `GET`  | `/api/apps/icon?bundleId=<id>` | Installed app icon as JSON: `{ok, bundleId, icon: {mimeType, data} \| null}`.                                                                                                                                                                                             |
| `GET`  | `/grid/api`                    | Simulator/device list.                                                                                                                                                                                                                                                    |
| `POST` | `/grid/api/start`              | Boot and register a simulator.                                                                                                                                                                                                                                            |
| `POST` | `/grid/api/shutdown`           | Shut down and unregister a simulator.                                                                                                                                                                                                                                     |
| `GET`  | `/grid/api/memory`             | Simulator capacity information.                                                                                                                                                                                                                                           |
| `GET`  | `/devtools`                    | WebKit Inspector target list.                                                                                                                                                                                                                                             |

```ts
import { simMiddleware } from "@expo/serve-sim/middleware";

const middleware = simMiddleware({ basePath: "/.sim" });
```

An embedding server must also forward WebSocket upgrades to
`middleware.handleUpgrade`; standalone serve-sim already does this.

### Reading `/logs`

One shared tail per device fills a byte-bounded buffer, so a reader sees recent
history rather than only what happens next.

| Param          | Effect                                                                                                                                                                                   |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `?snapshot`    | Return JSON instead of SSE. `?snapshot=0` keeps SSE even when the request accepts JSON.                                                                                                  |
| `?since=<seq>` | Only lines after that cursor. Compare against `oldestSeq` to detect a gap. Without it a stream replays the whole ring, up to 4 MB, before the first live line.                           |
| `?limit=<n>`   | At most `n` lines, keeping the newest.                                                                                                                                                   |
| `?envelope`    | Wrap each SSE frame as `{seq, at, raw}` so a stream reader can track its cursor. Default frames are the bare line, which is already JSON.                                                |
| `?follow`      | Start the device tail if it is not already running, and keep it running between polls. Without it a snapshot reads whatever is buffered and reports `status: "stopped"` when nothing is. |

The JSON body carries `device`, `lines`, `latestSeq`, `oldestSeq`, `bufferedBytes`,
`status` (`streaming` / `restarting` / `stopped`), and `streamError`.

### Reading `/crashes`

JSON returns `{meta, crashes}`. SSE sends `meta` (`{type, meta}`) and an
authoritative `list` (`{type, crashes}`) on every connection, then `crash` or
`recurred` (`{type, record}`) and `evicted` (`{type, id}`) updates. Replace the
local list on `list`; remove the matching id on `evicted`. A changed collection
status is sent in another `meta` frame on a heartbeat.

Pass `?tail=1` to an SSE request to keep the `user-apps` device log buffer running
for that connection so system daemon bursts cannot evict app logs (non-container
executables are captured only if the `all` buffer is also active). The preview
opts in while its Crashes section is expanded. JSON requests and requests
without `tail` do not hold this long-lived lease.

`meta` contains `schemaVersion`, `status` (`idle`, `watching`, or `unavailable`),
`statusError`, `reportsDir`, and `reportDelaySeconds` (an estimate, not a delivery
deadline). Crash summaries contain `occurrenceTimes` with each retained
occurrence's `key`, `capturedAt`, `capturedAtMs`, and `rawPath`, in oldest-first
order.

`/crashes/<id>?occurrence=<n>` returns `{record, occurrence, report, reportError}`.
`occurrence` includes its `index`, retained `total`, `incidentId`, `pid`,
`capturedAt`, `capturedAtMs`, `rawPath`, `frames`, `logTail`, and `logTailSource`.
An unavailable raw report returns `report: null` with `reportError`; the retained
occurrence is still returned.

## Authentication and state

Started with `--require-token`, which is how EAS runs it on the network,
serve-sim gates every route except `/healthz` and `/readyz`. The preview link
carries `?token=`, which the first page load trades for a cookie; API and SSE
callers send `Authorization: Bearer <token>` instead, and WebSocket upgrades
take the bearer or the cookie but never a query token. An authenticated caller
can read the token back as `execToken` from `GET {base}/api`.

Without that flag a loopback server is ungated, on the grounds that it is
already reachable by whoever is on the machine. Expose serve-sim on a network
only with the flag, or behind an authenticated proxy.

A gated SSE or API caller can authenticate three ways: `Authorization: Bearer
<token>`, the access cookie from a page that already traded its link token, or
`?token=<token>` on the request itself, which the gate accepts for anything that
is not a document navigation. The preview reads both streams over the control
socket, which authenticates once at the upgrade.

Every route takes `?device=<udid>` and falls back to the first registered
simulator without it, which is the wrong one as soon as two are running.

A crash report lands a few seconds after the process dies, so an empty
`crashes` array shortly after a crash means "not yet", not "nothing happened".
The `meta.reportDelaySeconds` field estimates that delay, and `meta.status` says
whether collection is running at all.

A stream opens with a `meta` frame and one `list` frame holding the current
records, then sends `crash`, `recurred` and `evicted` frames as they happen. A
reader that reconnects gets a fresh `list` and should replace its rows with it.

Repeats of the same crash collapse into one record, and the newest few are kept
as `occurrences`. The list omits them and reports `occurrenceCount` and
`logTailLines` instead; fetch `/crashes/<id>` for one occurrence, which carries
that occurrence's `.ips` path and `logTail`. Pass `?occurrence=<n>` to pick one,
oldest first, or omit it for the newest. Pass `?key=<key>` from `occurrenceTimes`
to get that occurrence wherever it sits now; a key that aged out returns `404`.

A tail holds the crashed app's own device-log lines from at or before the crash,
and `logTailSource` says how it was chosen: `app-windowed` (lines found),
`buffer-rolled-past` (the buffer no longer reached back that far, or the tail was
not running when the crash happened), `no-app-lines` (the window was there but
that process logged nothing), or `none` (nothing buffered for that device, or the
report carried no device, process name, or parsable crash time).

Crash tails inspect both the `user-apps` and `all` buffers when available
(preferring the richer or newer tail, with `user-apps` winning ties). The
`user-apps` buffer stays running while held by `/crashes?tail=1` or
`/logs?scope=user-apps&follow`, and the `all` buffer stays running while held by
`/logs?follow`; each stops 8 seconds after its last reader lets go. A JSON
`/crashes` request does not start either buffer, so a crash seen only through
JSON polling, or through a slower poller, has no tail lines (`none` or
`buffer-rolled-past`) unless one of those is open when it happens.

Prefer `npx @expo/serve-sim --list -q` over reading state files directly. The state
format is internal and may also contain short-lived TURN credentials.

### Screenshot image options

`POST /api/screenshot?device=<UDID>&maxWidth=402&format=jpeg&quality=80` returns a JPEG scaled to at most 402 pixels wide, preserving aspect ratio after display rotation. Scaling uses Core Image before native PNG encoding. Explicit-display, verified cold-session, and simctl fallback captures are resized after capture. PNG remains the default, and collected session artifacts stay PNG at the requested size.

The same options work on `screenshot.capture` with `params: { output: "binary", maxWidth: 402, format: "jpeg", quality: 80 }`. Binary replies keep the four-byte request ID prefix followed by image bytes. A JSON `{id, screenshotMetadata}` frame follows each binary frame when `actions.describe` reports `screenshot.capture.properties.output.binaryMetadataFrame: true`; it carries the same values as the `X-Expo-Screenshot-Metadata` header. Failures send `{id, error}` and no metadata frame. Do not reuse an ID until its metadata frame arrives. File-path output does not accept image options. JPEG output is lossy and does not preserve transparency.

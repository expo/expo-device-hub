# LLP 0008: Streaming and control protocol reference

**Type:** Spec
**Status:** Active
**Systems:** ServeEmu, Hub, HubClient, HubComponents
**Author:** Imported from expo/serve-emu in #78 (original authors are in that repo)
**Date:** 2026-09-09
**Revised:** 2026-10-02 (moved into the LLP corpus from `packages/serve-emu/packages/serve-emu/docs/protocol.md`; links and paths updated); 2026-10-17 (upgrade checklist revalidates the omitted server-default arguments); 2026-11-25 (touch coordinates in gRPC mode follow the frame's and the display's rotations; Claude Code, directed by Illia Panasenko); 2026-12-08 (planned live camera socket `/ws/camera` and camera HTTP fields; Claude Code, directed by Eric Dauenhauer); 2026-12-11 (`CameraWatcher` DEX detection for `inUse` and `physicalRotation`; Gemini 4 Neon, directed by Eric Dauenhauer); 2026-12-14 (review adjustments: subprotocol requirement, `start` detach/queue semantics, `inUse !== false` and `physicalRotation: null` fallback, router `/ws` parity notes, best-effort boot qualification; Gemini 4 Neon, directed by Eric Dauenhauer); 2026-12-15 (Android accessibility taps use display coordinates, Codex); 2026-12-16 (microphone follow-ups: standalone `?device=` mismatch `409`, discard pre-attachment binary PCM frames, router offline targeted `DELETE`, and cross-boot `syncBoot`/`verifyBoot` isolation; Gemini 4 Neon, directed by Eric Dauenhauer)
**Related:** LLP 0009, LLP 0029, LLP 0030

> File paths such as `src/…` are relative to `packages/serve-emu/packages/serve-emu`, unless the text gives a path from the repository root.

<!-- scrcpy-server-version: 4.0 -->

This document is the source of truth for the binary protocols implemented by
`serve-emu`. The vendored device server is scrcpy **4.0**, pinned by
`scripts/fetch-scrcpy.ts`. The host parser remains compatible with the scrcpy v3
and v4 stream layouts so that protocol changes fail explicitly instead of being
mistaken for video data.

The scrcpy socket protocol is an upstream implementation detail and may change
between scrcpy releases. `SEMU` is the separate `serve-emu` WebSocket metadata
format. Unless a field says otherwise, every multi-byte integer below is
big-endian.

## scrcpy transport

The host creates an adb forward from `tcp:<port>` to
`localabstract:scrcpy_<scid>`, starts the device server with audio disabled and
video and control enabled, then opens two TCP connections through that forward:

1. the video socket, carrying the device/codec preamble and framed Annex-B video;
2. the control socket, carrying input and video-reset messages.

The device waits for every enabled socket before streaming. With
`send_dummy_byte=true`, current upstream scrcpy writes one `0x00` dummy byte to
the first enabled socket, rather than one byte to every socket. The host must not
blindly discard the first byte: `parseVideoPreamble()` accepts the video preamble
at offset 0 or 1 and validates its codec and dimensions. The control socket is
drained for any device-to-host events that this package does not consume.

When gRPC supplies video but scrcpy supplies input, the host starts the same
device server with `video=false`, `audio=false`, and `control=true`. Only the
control socket is connected; device, stream, frame, and dummy-byte metadata are
disabled because no video preamble is read in this control-only mode.

## AIM compositor video

The AIM subscription and scrcpy control protocol dates from 2026-12-07.
For saved video, the Hub shares the subscription with the recorder. See
[LLP 0023](0023-android-recording-independent-of-stream.rfc.md#aim-recording-target)
for the device selection and recording limits.

A Hub operator can bind one local AIM compositor socket to one Android serial with
`--platform android --single-device <serial> --aim-video-socket <absolute-path>`.
The binding enables the `aim` capture source for that device. The guest runs a
control-only scrcpy server for input [observed: `src/aim-video.ts` and
`src/device-capabilities.ts`].

The subscriber sends 20 bytes on the Unix stream. The first four are ASCII
`AIMV`, followed by four big-endian unsigned 32-bit integers (version 1,
maximum dimension, maximum FPS and target bits per second). A zero requests
the producer's native dimension, source cadence or default bitrate respectively.
The producer returns a dummy byte, the scrcpy v4 H.264 preamble and normal v4
video packets. Configuration and an IDR make the subscription decodable. A
single byte `17` on this same socket requests fresh SPS/PPS and an IDR,
including when Android is idle. Closing the socket releases the subscription.
The ordinary scrcpy control socket carries gestures [observed: `src/aim-video.ts`].

The AIM video frame follows the unrotated panel. By default, taps and touches
use fractions of that frame, and `serve-emu` maps them to Android's
rotated display. Accessibility node bounds already follow the display.
The Hub marks both touch events from a node selection with
`coordinateSpace: "display"`. The standalone `POST /api/accessibility/tap`
uses the same marker and normalizes the node center by the snapshot's
`screen` size. Control-only scrcpy uses these coordinates directly with
the rotated display dimensions [observed:
`packages/@expo/hub-components/src/dashboard/AccessibilitySection.tsx`,
`src/server.ts` and `src/scrcpy-display-input.ts`].

## Video preamble

Both supported layouts begin with a 64-byte UTF-8 device name, padded with NUL
bytes. An optional dummy byte may precede it.

| Protocol | Bytes after the device name                                                                                                  |
| -------- | ---------------------------------------------------------------------------------------------------------------------------- |
| v3       | `u32 codec_id`, `u32 width`, `u32 height` (12 bytes)                                                                         |
| v4       | `u32 codec_id`, followed by a normal 12-byte session packet: `u32 session_flags`, `u32 width`, `u32 height` (16 bytes total) |

The v4 fields are not a new monolithic codec-metadata structure: the codec id is
immediately followed by the same session record that may appear later in the
packet stream. Its `session_flags` field has bit 31 set; bit 0 is the
`client_resized` flag. Dimensions must be between 1 and 16,384 inclusive.

Recognized FourCC values are:

| Hex          | Codec          |
| ------------ | -------------- |
| `0x68323634` | H.264 (`h264`) |
| `0x68323635` | H.265 (`h265`) |
| `0x00617631` | AV1 (`av1`)    |

The bundled browser UI currently supports H.264 only. A valid H.265 or AV1
preamble is therefore reported as an unsupported-codec error rather than passed
to WebCodecs.

## Video packets

Every packet begins with a 12-byte header. Video-frame payloads are Annex-B NAL
units and must be from 1 byte through 16 MiB. The host caps the total buffered
reader data at 32 MiB. EOF is clean only at a packet boundary; partial headers or
payloads are protocol errors.

### scrcpy v3 frame header

| Bits/bytes    | Meaning                                |
| ------------- | -------------------------------------- |
| PTS bit 63    | codec configuration packet             |
| PTS bit 62    | key frame                              |
| PTS bits 0-61 | presentation timestamp in microseconds |
| bytes 8-11    | `u32` payload size                     |

The first eight bytes are a single `u64` containing the flags and PTS. Both flag
bits are cleared before the PTS is exposed to callers.

### scrcpy v4 packet header

For a video frame, the 12 bytes are:

| Bits/bytes    | Meaning                                |
| ------------- | -------------------------------------- |
| PTS bit 63    | session packet (not a video frame)     |
| PTS bit 62    | codec configuration packet             |
| PTS bit 61    | key frame                              |
| PTS bits 0-60 | presentation timestamp in microseconds |
| bytes 8-11    | `u32` payload size                     |

When bit 63 is set, the same 12 bytes are a session packet instead:

| Bytes | Meaning                                               |
| ----- | ----------------------------------------------------- |
| 0-3   | `u32 flags`: bit 31 = session, bit 0 = client resized |
| 4-7   | `u32 width`                                           |
| 8-11  | `u32 height`                                          |

A session packet has no following video payload. It updates the active stream
dimensions; in particular, a packet with bit 0 set reports a client resize.
Codec-configuration packets set bit 62 and carry no meaningful PTS (the lower
PTS bits are zero in the upstream v4 stream).

Codec-configuration packets contain SPS/PPS data. `serve-emu` caches the latest
configuration and prepends it to key frames so that a browser joining or
refreshing mid-stream can initialize its decoder. Slow clients drop frames until
the next key frame and may request a video reset.

## Touch coordinates in gRPC mode

In `grpc-screenshot` mode, a touch passes through three coordinate spaces that can each be turned a different number of quarter turns:

- The **frame** is the emulator's panel turned by its physical rotation, which every gRPC image reports in `ImageFormat.rotation`. Turning the emulator with `adb emu sensor set acceleration 9.81:0:0` makes rotation 1 and a 2400x1080 frame on a 1080x2400 panel [observed: local probe, API 34 emulator 37.2.13].
- Emulator gRPC `sendTouch` takes **unrotated panel** pixels. The emulator does not apply its rotation; Android applies its own display rotation to the touch [observed: raw `ABS_MT_POSITION_X` in `getevent` scales x by the panel width at every rotation].
- scrcpy's control-only server injects in **display** coordinates: the panel turned by Android's display rotation [observed: `dumpsys input` recent events].

Android numbers both rotations the same way, so rotation 1 of the frame and of the display show the panel's top on the left. The two rotations differ whenever the foreground app does not follow the device. A portrait-locked launcher keeps display rotation 0 while the emulator is turned on its side, and `POST /api/orientation` locks the display rotation without turning the emulator. The frames do not carry the display rotation, so scrcpy input reads it with `dumpsys window displays` at the start of each tap, swipe or touch sequence and keeps it until the sequence's last pointer goes up, so one gesture never spans two coordinate spaces. A failed read falls back to assuming that the display follows the frame [observed: `createScrcpyDisplayControls` in `src/scrcpy-display-input.ts`]. A `wm size` override still scales scrcpy touches by the panel size rather than the display's.

## Control socket packets

The current scrcpy 4.0 server accepts the following messages written by
`src/input.ts`. Message type and action fields are unsigned bytes; actions are
`0` down, `1` up, and `2` move.

| Operation         | Type | Wire layout                                                                                                                                             | Size        |
| ----------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| Inject keycode    | `0`  | `u8 type`, `u8 action`, `i32 keycode`, `i32 repeat`, `i32 meta_state`                                                                                   | 14 bytes    |
| Inject text       | `1`  | `u8 type`, `u32 utf8_length`, UTF-8 bytes                                                                                                               | 5 + N bytes |
| Inject touch      | `2`  | `u8 type`, `u8 action`, `u64 pointer_id`, `i32 x`, `i32 y`, `u16 screen_width`, `u16 screen_height`, `u16 pressure`, `u32 action_button`, `u32 buttons` | 32 bytes    |
| Back or screen-on | `4`  | `u8 type`, `u8 action`                                                                                                                                  | 2 bytes     |
| Reset video       | `17` | `u8 type`                                                                                                                                               | 1 byte      |

Text is capped at 300 UTF-8 bytes and truncated only at a Unicode character
boundary. HTTP/WebSocket gesture coordinates are normalized from 0 through 1,
then converted to screen pixels before the touch packet is encoded. Home,
Recents, and Power use inject-keycode packets; Back uses type 4. Input must stay
on this socket rather than falling back to `adb shell input`, which adds
significant latency.

## `SEMU` WebSocket frame metadata

Plain `/ws` clients receive the raw Annex-B access unit in each binary WebSocket
message. Clients connecting to `/ws?frame-meta=1` receive one `SEMU` header
followed by the Annex-B access unit. There is no payload-length field because the
WebSocket message boundary supplies it.

### v1 (16 bytes)

| Bytes | Meaning                          |
| ----- | -------------------------------- |
| 0-3   | magic `SEMU` (`0x53454d55`)      |
| 4     | version `1`                      |
| 5     | flags; bit 0 = key frame         |
| 6-7   | reserved, zero                   |
| 8-15  | `u64` scrcpy PTS in microseconds |

### v2 (24 bytes)

v2 keeps all v1 fields and appends:

| Bytes | Meaning                                           |
| ----- | ------------------------------------------------- |
| 16-23 | `u64` server send time as Unix-epoch microseconds |

The server writer always emits v2. The shared browser/server parser accepts v1,
v2, and raw Annex-B messages. Unknown magic or version values are treated as raw
payloads. A PTS larger than JavaScript's safe integer range is exposed as
`null`; v1 and raw messages have no server send time.

## Golden byte sequences

These examples use H.264, dimensions 1080 (`0x0438`) by 1920 (`0x0780`), and
PTS 42 (`0x2a`). They are mirrored by the parser fixtures and must change
together with this document.

```text
v3-preamble-tail: 683236340000043800000780
v4-preamble-tail: 68323634800000000000043800000780
v3-key-header:    400000000000002a00000004
v4-key-header:    200000000000002a00000004
v4-resize:        800000010000043800000780
semu-v1:          53454d5501010000000000000000002a
semu-v2:          53454d5502010000000000000000002a00000000000f4240
```

The `SEMU` examples set the key-frame flag. The v2 send timestamp is 1,000,000
microseconds (1,000 milliseconds after the Unix epoch). A video payload follows
each `SEMU` header in an actual WebSocket message.

## scrcpy upgrade checklist

Treat a scrcpy server bump as a protocol change, even when upstream release
notes do not call one out.

1. Change `SCRCPY_VERSION` in `scripts/fetch-scrcpy.ts` and fetch the new server.
2. Compare upstream `DesktopConnection`, `Streamer`, `ControlMessage`,
   `ControlMessageReader`, and server-option parsing with the pinned version.
   Revalidate `SCRCPY_SERVER_DEFAULT_ARGS` in `src/scrcpy.ts` against the new
   `Options.java` defaults.
3. Revalidate socket order and dummy-byte behavior; the device-name and stream
   preambles; v3/v4 session, configuration, and key-frame flags; PTS masking;
   payload bounds; and every encoder in `src/input.ts`.
4. Update the fixture version and golden bytes used by the scrcpy frame and
   `SEMU` tests. Update the version marker at the top of this file and any
   README version references in the same change.
5. Run the focused parser, frame-metadata, protocol-document, and README-sync
   tests, then run `bun run check` from the repository root.
6. With a booted emulator or device, verify the first video frame, browser
   refresh recovery, orientation/size changes, reset-video recovery, tap,
   swipe, text, key, Back, and multiple simultaneous clients.
7. Pack the npm workspace and confirm that its generated `README.md` is present
   and that every local link resolves inside the packed package. This document
   is not packed; it lives in the repository's `llp/` corpus.

## Live microphone socket (`/ws/microphone`)

`/ws/microphone` carries live mono PCM audio from a browser or agent into one Android emulator's microphone (`MicInjector` / `MicJitterBuffer`, [LLP 0026](0026-device-audio-input.decision.md)). It is separate from the video `/ws` and needs no stream session, so it never starts video capture.

- **Paths:** `/ws/microphone` (standalone server), `<mount>/ws/microphone` (router), `<Hub base path>/vendor/serve-emu/ws/microphone` (Expo Device Hub, registered under `gatedSocket` with `scopeEmuRequest` and `router.authorizeUpgrade`).
- **Query parameters:** optional `?device=<serial>`, `?sampleRate=<8000..192000>` (default `44100`), and `?label=<1..200 chars>` (default `"browser"`). On the standalone server, an explicit `?device=` that does not match the active serial is rejected before upgrading with HTTP `409` (`device_mismatch`, matching `/webrtc/offer`). On the router without `?device=`, if multiple devices are online and no online `selectedSerial` is set, the upgrade is refused (`1008`).
- **Auth & origin:** Standalone checks the server token and same-host `Origin` before upgrading; the router checks session token and `isAllowedMutationOrigin` (both with and without a token) on attach.
- **Binary frames (client → server):** bytes `0..3` are `uint32 LE` sample rate (`8,000..192,000 Hz`); the remaining bytes are mono signed 16-bit LE PCM resampled to 44.1 kHz and attenuated −6 dB inside the 240 ms `MicJitterBuffer`. Max binary frame is `MAX_MIC_WS_FRAME_BYTES` (256 KiB; Bun `maxPayloadLength` and Hub CLI `maxPayload` cap at 512 KiB). Oversized frames close with `1009`; malformed frames (< 4 bytes or invalid sample rate) receive `{"type":"error","error":"<text>"}` while keeping the socket open. On the router, binary frames that arrive before attachment (`mic-status`) are discarded after the `1009` size check rather than replayed, so pre-recording PCM cannot leak into a recording that starts before device lookup completes.
- **Text frames (client → server):** `{"type":"stop"}` (max `MAX_MIC_WS_TEXT_BYTES` = 4 KiB UTF-8; larger closes `1009`). The server reverts the source to `silence` while keeping the long-lived gRPC `injectAudio` call open (LLP 0026 Android rule 3), replies with `mic-status`, and closes `1000` (`stopped`). Sending `stop` during async device lookup closes `1000` without taking ownership or clearing an existing clip.
- **Text frames (server → client):** `{"type":"mic-status","microphone":<MicrophoneStatus>}` on attach and after client `stop`; `{"type":"mic-stopped","reason":"replaced"|"stopped"|"shutdown"}` before closing when another source replaces the stream (`1000`), HTTP `DELETE` or a busy `injectAudio` (`grpc-status 9`, preceded by `error`) stops it (`1000`), or emulator/server shutdown disposes it (`1001`); `{"type":"error","error":"<text>"}` on bad frames or post-upgrade refusal.
- **Ownership & disposal:** Single-writer ownership ordered with HTTP mutations via `MicInjectors` operation IDs and emulator boot identity (`syncBoot` / `verifyBoot`, which reject disappearing-boot uploads, unknown-boot disconnects, and boot switches during reconnect endpoint discovery). `DELETE /api/microphone/audio?device=<serial>` on the router clears the source and closes any live socket (`mic-stopped: stopped`) even during an ADB disconnect while keeping the underlying gRPC call open if the emulator boot is unchanged. `router.disposeMicrophone(serial)` and `router.disposeAllMicrophones()` notify live sockets with `mic-stopped: shutdown` and close `1001` before teardown.

## Live camera socket (`/ws/camera`)

> **Status of this section.** This contract is planned and not built yet. It follows [LLP 0030](0030-serve-emu-live-camera.decision.md), which is `Draft`. It is fixed enough that the serve-emu feed engine and the socket transport can be written in parallel. Points that are not decided are in [Camera contract open points](#camera-contract-open-points). The route, the authorization, and the message names follow [`/ws/microphone`](#live-microphone-socket-wsmicrophone).

`/ws/camera` carries live browser frames to the cameras of one emulator. It also pushes camera status to the browser. It is separate from the video `/ws`. It needs no stream session, so it never starts video capture.

### Route and authorization

| Host                          | Path                                                                     |
| ----------------------------- | ------------------------------------------------------------------------ |
| serve-emu standalone server   | `/ws/camera`                                                             |
| serve-emu router (middleware) | `<mount>/ws/camera`                                                      |
| Expo Device Hub               | `<Hub base path>/vendor/serve-emu/ws/camera` (`${EMU_PREFIX}/ws/camera`) |

The standalone server (`src/server.ts`) and the router (`src/middleware.ts`) check credentials in different ways today. `/ws/camera` follows the rules of `/ws` on its host, with an explicit `Origin` check added in the router's camera attach path.

| Rule              | Standalone server                                                                                                                                                                       | Router, and the Hub through the router                                                                                                                                                                                                                                                                          |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Token             | Optional on loopback when no token is configured (`!authToken`); otherwise `Authorization: Bearer <token>`, the `semu_session` cookie, or `?token=` (`presentedToken`). No subprotocol. | `Authorization: Bearer <token>` or the subprotocol `serve-emu.token.<token>`. Never `?token=` (`upgradeHasSessionToken` in `src/session-token.ts`). The Hub's `gatedSocket` also accepts a same-origin session cookie and forwards the bearer token (`packages/expo-device-hub/src/server/session-auth.ts`).    |
| Origin            | A present `Origin` must have the same host as the `Host` header (`originAllowed`).                                                                                                      | The mutation `Origin` policy (`isAllowedMutationOrigin` in `src/origin-policy.ts`), checked explicitly in the camera attach path (`router.authorizeUpgrade` and `/ws`'s `attachWebSocket` currently check only the token).                                                                                      |
| Device            | The device of the current session. `?device=` has no effect.                                                                                                                            | `?device=<serial>`. Without it: `resolveSerial` in `src/middleware.ts` (the selected device if still online, else the first online device; consistent with `/ws` and `/api/camera/*`). Refused only when no device is online or the requested serial is not connected. [confirmed: Eric Dauenhauer, 2026-12-14] |
| Where refusals go | HTTP status before the upgrade.                                                                                                                                                         | Close code after the upgrade.                                                                                                                                                                                                                                                                                   |

- The Hub registers `${EMU_PREFIX}/ws/camera` with `gatedSocket` (which accepts bearer, token subprotocol, or same-origin cookie auth and forwards the bearer token). Its handler calls `scopeEmuRequest`, then `router.authorizeUpgrade`, then the camera attach of the router. It never calls `router.ensure`, so no video session starts.
- The router checks the token and `isAllowedMutationOrigin` when it attaches the socket, and closes a socket that fails either check. So a host that skips `authorizeUpgrade` fails closed.
- Subprotocol answer: when the client offers one or more `Sec-WebSocket-Protocol` values (as browser `hub-client` does with `serve-emu.token.<token>`), the server must select an offered subprotocol in the `Sec-WebSocket-Protocol` response header; per RFC 6455 / WHATWG WebSockets, browsers fail the handshake if the server omits it. Omitting `Sec-WebSocket-Protocol` is permitted only when the client offered none.

The standalone server refuses an upgrade with an HTTP status:

| Condition                                   | HTTP status |
| ------------------------------------------- | ----------- |
| No token, or a wrong token                  | 401         |
| Origin not allowed                          | 403         |
| The device is not an emulator               | 409         |
| The emulator is stopped or is not connected | 409         |

The router refuses after the upgrade. It sends one `error` message and then closes the socket. A missing token is the exception: it gets no `error`.

| Condition                                 | `error.code`         | Close code | Close reason                       |
| ----------------------------------------- | -------------------- | ---------- | ---------------------------------- |
| No token, or a wrong token                | (no `error` sent)    | 1008       | `Unauthorized`                     |
| Origin not allowed                        | `forbidden-origin`   | 1008       | `forbidden origin`                 |
| The device cannot be resolved             | `device-unavailable` | 1008       | `device unavailable`               |
| The device is not an emulator             | `not-emulator`       | 1008       | `camera needs an Android emulator` |
| serve-emu stops while the socket attaches | `unavailable`        | 1001       | `shutdown`                         |
| An unexpected server error during attach  | `unavailable`        | 1011       | `camera unavailable`               |

A socket that has attached is never refused. When serve-emu or the emulator stops later, see [Disposal](#disposal).

### Early messages

The router resolves the device after the upgrade. Messages that arrive before the attach go into one ordered queue:

- A message larger than its limit (2 MiB binary, 4 KiB text) closes the socket with 1009 at once.
- A new binary message removes the earlier binary message from the queue, if there is one, and goes to the end. So `[frame 1, start, frame 2]` becomes `[start, frame 2]`.
- Text messages stay in order. `stop` gets no special treatment, and messages after a `stop` stay in the queue.
- The queue holds at most 16 text messages. A 17th text message closes the socket with 1008 (`too many early messages`). So the queue never drops a text message. A client should wait for the first `camera-status` before it sends.
- After the attach, the server sends the first `camera-status`. Then it handles the queue in order.

The standalone server upgrades only after it knows the device, so it has no early messages.

### Binary messages, client to server

- One binary message is exactly one complete JPEG file. There is no header.
- Why there is no header: the socket is bound to one emulator when it opens, so a frame needs no device ID. (The iOS control socket adds a device ID because one socket serves many simulators.) The WebSocket message boundary gives the length. The `/ws/microphone` header carries the sample rate, and a JPEG needs no equivalent.
- The largest binary message is `MAX_CAMERA_WS_FRAME_BYTES` = 2 MiB. A larger message closes the socket with 1009 (`message too large`). Bun's `maxPayloadLength` applies to the whole standalone server, so it must be larger than the limit of every socket kind. Each socket kind then closes its own oversize message with 1009. `/ws/microphone` uses the same pattern.
- A frame should be 1280×960 (4:3). In portrait (physical rotation 0 or 2), the browser draws the subject into the left 720×960 region. In landscape (rotation 1 or 3), it draws the full frame. When `physicalRotation` is `null` (for example during `dumpsys media.camera` fallback or one-shot `GET /api/camera`), the browser derives portrait vs. landscape from the stream's display aspect ratio when available, falling back to portrait (left 720×960 region) if unknown. [confirmed: Eric Dauenhauer, 2026-12-14] See [LLP 0030](0030-serve-emu-live-camera.decision.md#portrait-crop).
- serve-emu checks only that the message is at least 4 bytes, that its first 2 bytes are `FF D8`, and that its last 2 bytes are `FF D9`. So a message with bytes after the `FF D9` marker fails. serve-emu never decodes the frame. A message that fails the check gets an `error` with the code `bad-frame`. The socket stays open, and the picture does not change.
- serve-emu applies a frame only from the socket that owns the feed while the source is `browser` (see `start`). A frame from another socket gets an `error` with the code `not-owner`, at most once per second for each socket. serve-emu drops that frame.
- The latest frame wins. serve-emu keeps at most one waiting frame for each emulator. A newer frame replaces the waiting frame. All reloads of an emulator share one queue with one reload in flight (see [Reload queue](#reload-queue)).
- serve-emu applies no live frame while `camera.inUse` is `false`. It keeps the latest frame as the waiting frame and applies it when `inUse` becomes `true` or `null`. When `inUse` is `null`, serve-emu applies frames. It starts at most 15 live-frame reloads per second; an earlier frame waits. A frame that waits gets no `error`. (LLP 0030, feed engine rules 14 and 15.)

The client must:

- Send at most 15 frames per second.
- Skip a frame while the `bufferedAmount` of its socket is more than 512 KiB (the iOS value). So the browser hop holds about one frame at most.
- Stop the encode while `camera.inUse` is `false`, and encode whenever `camera.inUse !== false` (resuming on `true`, or on `null` if detection fails so a `false -> null` transition does not stall encoding).
- Stop the encode when it receives `camera-stopped`, or a `camera-status` with `owner: false`.

### Text messages, client to server

A text message is one JSON object. The largest text message is 4 KiB in UTF-8. A larger message closes the socket with 1009. A message that is not valid JSON, or that has an unknown `type`, gets an `error` with the code `bad-message`. The socket stays open.

| Message                                                | Effect in `environment` mode                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{"type":"start"}`                                     | Serialized through the reload queue: this socket becomes the owner of the feed, `source` becomes `browser`, and `streaming` resets to `false`. Any previous owner gets `camera-stopped` with `replaced` and its waiting frame is discarded. If the applied scene is `image`, `video`, or `webcam`, serve-emu detaches it by reloading to `placeholder` before applying live frames (matching iOS `LLP 0007.001`, so switching from `webcam:` or `videofile:` while `inUse: false` never activates the old source when an app opens the camera). If the applied scene is already `placeholder` or `browser`, no detach reload is sent, and `start` acts as a queue barrier after any earlier queued source change. If this socket already owns the feed, `start` changes nothing. |
| `{"type":"stop"}`                                      | Disable. The source becomes `placeholder`. If another socket owns the feed, that socket gets `camera-stopped` with `stopped`. The socket that sent `stop` stays open.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `{"type":"select-source","source":<CameraSourceSpec>}` | The source changes to `source`. An owner gets `camera-stopped`: `stopped` for `placeholder`, and `replaced` for the other kinds. The socket that sends this message does not become an owner.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

In a mode other than `environment`, each of these messages fails. The code is `live-unsupported` when `liveSupported` is `false`, and `emulator-restart-required` when it is `true`. The still-image HTTP routes continue to work as on `main`.

`CameraSourceSpec` is one of these values:

| Value                                | Meaning                                                                                                                          |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `{"kind":"placeholder"}`             | serve-emu's "no image set" test card.                                                                                            |
| `{"kind":"image"}`                   | The stored still image (see [Still-image routes](#still-image-routes)). It fails with `no-image` when no custom image is stored. |
| `{"kind":"video"}`                   | The stored video file. It fails with `no-video` when no video is stored.                                                         |
| `{"kind":"webcam","id":"<host id>"}` | A host webcam. See [Webcam IDs](#webcam-ids).                                                                                    |

`browser` is not a `CameraSourceSpec`. Only `start` selects it, because the browser source needs a socket that sends frames.

When the socket of the owner closes, the source becomes `placeholder`, if that socket is still the owner. This has the same effect as `stop`.

#### Webcam IDs

A client never gives a file path or raw `environment.ini` text. The `id` of a `webcam` source is the only client value that goes into `environment.ini`, so serve-emu checks it:

- It must be a non-empty string of at most 256 characters, with no control characters (U+0000 to U+001F, and U+007F). So it cannot add a line to `environment.ini`.
- It must be equal to an `id` in the current host webcam list (`GET /api/camera/webcams`). An empty `id` is refused, because `webcam:` with no ID opens the default webcam. The alias `webcam0` is not an ID; `webcam:webcam0` fails in the emulator.
- A value that fails a check gets an `error` with the code `unknown-webcam`.

### Text messages, server to client

| Message                                                                | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{"type":"camera-status","camera":<CameraStatus>,"owner":<boolean>}`   | Once after the attach. Then to every camera socket of the emulator after each change of `source`, `webcamId`, the stored image (`feeds[]`, also when the source stays `image`), the owner, `streaming`, `inUse`, `activeCameras`, `physicalRotation`, `mode`, `emulatorRestartRequired`, or `liveSupported`. So a client with an attached socket needs no HTTP poll to see another client's upload. `camera` is the same object as in `GET /api/camera`. `owner` is `true` only for the socket that owns the feed. A request that changes nothing gets a `camera-status` only to its sender. |
| `{"type":"camera-stopped","reason":"replaced"\|"stopped"\|"shutdown"}` | To the owner when it loses the feed, before the `camera-status` of that change. `replaced`: another source or socket took the feed. `stopped`: a Disable (`stop`, a `placeholder` selection, or the same change over HTTP). `shutdown`: see [Disposal](#disposal). After `replaced` or `stopped`, the socket stays open and continues to get `camera-status`.                                                                                                                                                                                                                                |
| `{"type":"error","error":"<text>","code":"<code>"}`                    | A message failed. The socket stays open, except for the refusals above.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

The error codes are:

| Code                                                     | Meaning                                                           |
| -------------------------------------------------------- | ----------------------------------------------------------------- |
| `bad-message`                                            | The text message is not valid.                                    |
| `bad-frame`                                              | The binary message is not a complete JPEG.                        |
| `not-owner`                                              | A frame from a socket that does not own the feed.                 |
| `live-unsupported`                                       | The emulator version cannot change its camera source at runtime.  |
| `emulator-restart-required`                              | The emulator can, but it did not start in `environment` mode.     |
| `no-image`                                               | No custom still image is stored.                                  |
| `no-video`                                               | No video is stored.                                               |
| `unknown-webcam`                                         | The webcam `id` is not valid.                                     |
| `reload-failed`                                          | The emulator refused a reload. See [Reload queue](#reload-queue). |
| `forbidden-origin`, `device-unavailable`, `not-emulator` | Refusals after the upgrade.                                       |
| `unavailable`                                            | Any other server failure.                                         |

`error` is text for people. A client acts only on `code`.

Three differences from `/ws/microphone` are deliberate:

- A new camera socket does not claim the feed. `start` claims it. So the Hub can keep one socket open for status and not take the feed from another tab.
- `stop`, `replaced`, and `stopped` do not close the camera socket, because the socket is also the status channel.
- Every `error` has a `code`. The microphone `error` message has only `error` text (`WsMicErrorMessage` in `src/shared/websocket-contracts.ts`).

### Reload queue

serve-emu sends every `reloadEnvironment` call for one emulator through one queue, with one call in flight. Live frames, `start`, `stop`, `select-source`, `PUT /api/camera/source`, `POST` and `DELETE /api/camera/image`, and the close of the owner's socket all use this queue.

- Frames: the queue holds at most one waiting frame (latest wins).
- Source changes are never dropped. They run in the order that serve-emu accepted them, and each HTTP request waits for its own reload.
- When serve-emu accepts a change away from `browser` (or a `start` takeover from another owner), it does these steps at once, before the queued operation runs: it removes the previous owner's waiting frame, it stops applying frames from the old owner, it resets `streaming` to `false`, and it sends `camera-stopped` to the old owner. A frame reload that is already in flight finishes first. Then the queued source operation runs, so no frame from the old owner can replace the new source.
- `source` in the status changes only when its queued operation completes: when the `reloadEnvironment` call succeeds for `image`, `video`, `webcam`, and `placeholder`, or for `start`, once its queued detach reload to `placeholder` (when switching from `image`, `video`, or `webcam`) or queue barrier (when already on `placeholder` or `browser`) completes.
- When a source reload (including a `start` detach reload) fails, the requester gets `reload-failed` (HTTP `502`), and the emulator keeps its previous picture. If the previous source was `browser`, the old owner stays evicted. serve-emu then sends one `placeholder` reload, so the app does not keep a frozen browser frame. `source` reports the source that the emulator shows after these reloads.
- When a reload fails with gRPC status `UNIMPLEMENTED` (12), serve-emu sets `liveSupported` to `false` until the emulator restarts. The owner gets `error` with `live-unsupported`, then `camera-stopped` with `stopped`. Every socket gets a `camera-status`. Later live requests fail with `live-unsupported`.

### Disposal

The router has `disposeCamera(serial)`, like `disposeMicrophone(serial)` for `/ws/microphone`. serve-emu calls it from `POST /api/avds/stop` and from its stop of all devices. The Hub calls it from `shutdownHubDevice` and `removeHubDevice`.

- It sends `camera-stopped` with `shutdown` to the owner. Then it closes every camera socket of that emulator with 1001 (`shutdown`). Sockets that do not own the feed get only the close.
- It removes the feed engine, the reload queue, the `CameraWatcher` process, the fallback poller, the restart backoff timer, the stored values (`liveSupported`, `mode`, `physicalRotation`), and the slot files of that serial. So a new emulator with the same serial starts clean.
- If an emulator exits externally without `disposeCamera(serial)` (for example `adb emu kill`, a crash, or closing the emulator window) and a new emulator boots on the same serial, serve-emu detects the emulator change (via gRPC discovery PID/token or watcher exit) and runs the same teardown before reusing the serial.
- When serve-emu itself stops, it does the same for every emulator.

### Close codes

| Code | Meaning                                                                      |
| ---- | ---------------------------------------------------------------------------- |
| 1000 | The client closed the socket.                                                |
| 1001 | serve-emu or the emulator stops (`shutdown`).                                |
| 1008 | Refused: token, origin, device, not an emulator, or too many early messages. |
| 1009 | A message is larger than its limit.                                          |
| 1011 | An unexpected server error during attach.                                    |

## Camera HTTP API

> **Status of this section.** The existing `/api/camera` and `/api/camera/image` routes are live on `main` in `imagefile` mode. The new `GET /api/camera` fields, `environment` mode semantics, and new routes (`PUT /api/camera/source`, `GET /api/camera/webcams`) below are planned and not built yet; they follow [LLP 0030](0030-serve-emu-live-camera.decision.md) (`Draft`).

The existing camera routes stay. They get new fields and a second camera mode. The `/ws/camera` socket and the HTTP routes act on the same feed engine.

Two implementations serve these routes today. `handleCameraRequest` in `src/camera.ts` is mounted by the standalone server and the router. Its failure body is `{ "ok": false, "error": "<text>" }`, with a `code` for body errors. `src/api/routes/camera.ts` uses `ApiError`. The new routes and fields go into both. A failure of a new route returns `{ "ok": false, "code": "<camera code>", "error": "<text>" }`, with the codes of the socket.

### `GET /api/camera`

The response is `{ "ok": true, "camera": <CameraStatus> }`. The existing fields keep their names and types: `serial`, `supported`, `wiredAtLaunch`, `launchArgs`, and `feeds`. These fields are new:

| Field                     | Type                                                                   | Meaning                                                                                                                                                                                                                                                                                                                                           |
| ------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`                    | `"environment"` \| `"imagefile"` \| `null`                             | How the running emulator's cameras are wired. See the rules below.                                                                                                                                                                                                                                                                                |
| `liveSupported`           | boolean                                                                | The emulator version supports `environment` mode (36.6.11 or later), and no reload returned `UNIMPLEMENTED`.                                                                                                                                                                                                                                      |
| `emulatorRestartRequired` | boolean                                                                | `true` when `supported` and `liveSupported` are `true` and `mode` is not `"environment"`. A restart of the emulator from serve-emu or the Hub enables the live sources. It is never `true` for an emulator launched by serve-emu (`--camera`) or the Hub whose pre-boot camera preparation succeeded, and no camera source needs an app relaunch. |
| `source`                  | `"placeholder"` \| `"image"` \| `"video"` \| `"browser"` \| `"webcam"` | The current source. In other modes than `environment`, it is `image` when a facing has a custom image, else `placeholder`.                                                                                                                                                                                                                        |
| `webcamId`                | string \| `null`                                                       | The host webcam ID when `source` is `"webcam"`. Otherwise `null`.                                                                                                                                                                                                                                                                                 |
| `streaming`               | boolean                                                                | `true` while `source` is `"browser"`, a socket owns the feed, and serve-emu applied a frame less than 2 s ago.                                                                                                                                                                                                                                    |
| `inUse`                   | boolean \| `null`                                                      | `true` when an app has camera 10 or 11 open (`CameraWatcher` availability events, or `dumpsys media.camera` fallback). `null` when serve-emu could not read it.                                                                                                                                                                                   |
| `activeCameras`           | `{ "cameraId": string, "facing": "back" \| "front" }[]`                | The cameras that apps have open. Camera ID `"10"` is `back`, and `"11"` is `front`. The list is empty when no app uses a camera, or when `inUse` is `null`.                                                                                                                                                                                       |
| `physicalRotation`        | `0` \| `1` \| `2` \| `3` \| `null`                                     | The physical rotation of the emulator in quarter turns, numbered as in [Touch coordinates in gRPC mode](#touch-coordinates-in-grpc-mode). `null` when not known.                                                                                                                                                                                  |

Rules for `mode`:

- `"environment"`: `hardware-qemu.ini` in the AVD data directory has `hw.camera.back = environment` and `hw.camera.front = environment`, and the AVD directory has an `environment.ini` with `version = 1`. Without that file, every reload fails, so `environment` flags alone do not count.
- `"imagefile"`: both facings have `imagefile:` with serve-emu's feed paths, as `readCameraWiring` in `src/camera.ts` checks today.
- `null`: any other value, including mixed facings, or a device that is not an emulator.

Other rules:

- `wiredAtLaunch` is `true` when `mode` is not `null`.
- `launchArgs` gives the flags that serve-emu uses for a new launch: `["-camera-back", "environment", "-camera-front", "environment"]` when `liveSupported` is `true`, else today's `imagefile:` flags. So a client that sees `emulatorRestartRequired` can show the flags. An `environment` launch that serve-emu does not own also needs `environment.ini` with `version = 1` in the AVD directory.
- `feeds[]` describes the stored still image, not the current source. In `environment` mode, both entries describe the one stored image, with the same `digest` and `path`. The stored image is the placeholder test card until `POST /api/camera/image`, and again after `DELETE`. `start`, `stop`, and `select-source` do not change it. `placeholder: true` keeps its meaning on `main`: no custom image is stored.
- When `supported` is `false` (not an emulator), serve-emu runs no `dumpsys` and no gRPC. The new fields are `mode: null`, `liveSupported: false`, `emulatorRestartRequired: false`, `source: "placeholder"`, `webcamId: null`, `streaming: false`, `inUse: null`, `activeCameras: []`, and `physicalRotation: null`.
- A client must accept a response without the new fields, from an older serve-emu. It uses `mode: wiredAtLaunch ? "imagefile" : null`, `liveSupported: false`, `emulatorRestartRequired: false`, `source: "image"` when a `feeds[]` entry has `present: true` and `placeholder: false` (else `"placeholder"`), `webcamId: null`, `streaming: false`, `inUse: null`, `activeCameras: []`, and `physicalRotation: null`.

### Still-image routes

`GET`, `POST`, and `DELETE /api/camera/image?facing=back|front` keep their request and response shapes. The body of `POST` is still a PNG of at most 32 MB. An unknown `facing` returns `400` in both modes, as on `main`. A missing `facing` means `back`.

| Route                      | `imagefile` mode, and `null` mode (as on `main`)                                                                   | `environment` mode                                                                                                                                            |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/camera/image`    | The image of `facing`: the placeholder test card when no custom image is set. `404` only when the file is missing. | The one stored image, with the same rules. serve-emu checks `facing` and then ignores it.                                                                     |
| `POST /api/camera/image`   | Sets the image of `facing` at its fixed path.                                                                      | Stores the one image for both facings, at a new path (see below), and selects the `image` source. An owner of the feed gets `camera-stopped` with `replaced`. |
| `DELETE /api/camera/image` | Clears the image of `facing`.                                                                                      | Clears the stored image. If the source is `image`, it becomes `placeholder`. Other sources do not change.                                                     |

- An old client that sets one facing continues to work in both modes. In `environment` mode, the other facing shows the same image ([LLP 0030](0030-serve-emu-live-camera.decision.md#one-feed-for-both-cameras)).
- In `environment` mode, each stored image and each stored video gets a new file name. The emulator skips a reload whose text equals the current text, so a second upload at the same path would not show. serve-emu removes the old file after the reload that replaces it returns. The fixed per-facing paths stay for `imagefile` mode, because the emulator reads them again when an app reopens the camera.
- serve-emu makes every `imagefile:` and `videofile:` path under its feed root, from the sanitized serial. It refuses to write `environment.ini` text when a path has a control character (for example a CR or LF in `SERVE_EMU_CAMERA_DIR`), with the code `unavailable`.

### New routes

| Route                     | Body and response                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUT /api/camera/source`  | Body: one `CameraSourceSpec` as JSON, at most 8 KiB (`MAX_JSON_BODY_BYTES`; a larger body returns `413`). Response: `{ "ok": true, "camera": <CameraStatus> }`. It has the same effect as `select-source`. A `browser` kind, a bad body, an `unknown-webcam` ID, or a device that is not an emulator returns `400`, as the other camera HTTP routes do (`CameraInputError`). `live-unsupported`, `emulator-restart-required`, `no-image`, and `no-video` return `409`. `reload-failed` returns `502`. |
| `GET /api/camera/webcams` | Response: `{ "ok": true, "webcams": [{ "id": string, "name": string }] }`. `id` is the raw host device ID from `emulator -webcam-list` or gRPC `getHostCameras`, never the `webcam0` alias. The list is empty when the host has no webcam. A failed discovery returns `502` with the code `unavailable`. The list belongs to the host, but the route sits with the other camera routes, so the router resolves a device first and returns `503` when it has none.                                     |

The physical-device status differs on purpose between the two transports: the camera mutation HTTP routes return `400` (while `GET /api/camera` returns `200` with `supported: false`, as on `main`), and the standalone `/ws/camera` upgrade returns `409` (as `/ws/microphone` does).

### Camera contract open points

1. **Video upload.** The route that stores a video file for `{"kind":"video"}` is not defined. The video PR defines it. Until then, `select-source` with `video` returns `no-video`.
2. **Physical rotation.** `CameraWatcher` reads `physicalRotation` from `SensorManager` `TYPE_ACCELEROMETER` ([LLP 0030](0030-serve-emu-live-camera.decision.md#detection-of-an-app-that-uses-the-camera)). Nobody tested whether rotation 2 crops like rotation 0, or how a tablet with a landscape natural orientation reports its rotation.
3. **Fallback poll rate.** Primary detection is event-driven via `CameraWatcher`. When falling back to `dumpsys media.camera` polling, the poll runs at 1 Hz while a camera socket is open.
4. **Owner timeout.** An owner that stays connected but sends no frames keeps the feed. `streaming` becomes `false` after 2 s, but the source does not change. iOS detaches the feed after a timeout. Decide whether Android does the same.
5. **Frame cap.** 2 MiB is a proposal. The transport PR can change it if a measurement gives a reason.
6. **One standalone auth rule.** The standalone server and the router accept tokens in different ways. A later change can make the standalone server use the router helpers for all sockets.

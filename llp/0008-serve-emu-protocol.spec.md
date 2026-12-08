# LLP 0008: Streaming and control protocol reference

**Type:** Spec
**Status:** Active
**Systems:** ServeEmu, Hub, HubClient
**Author:** Imported from expo/serve-emu in #78 (original authors are in that repo)
**Date:** 2026-09-09
**Revised:** 2026-10-02 (moved into the LLP corpus from `packages/serve-emu/packages/serve-emu/docs/protocol.md`; links and paths updated); 2026-10-17 (upgrade checklist revalidates the omitted server-default arguments); 2026-11-25 (touch coordinates in gRPC mode follow the frame's and the display's rotations; Claude Code, directed by Illia Panasenko); 2026-12-08 (planned live camera socket `/ws/camera` and camera HTTP fields; Claude Code, directed by Eric Dauenhauer)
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

Android numbers both rotations the same way, so rotation 1 of the frame and of the display show the panel's top on the left. The two rotations differ whenever the foreground app does not follow the device. A portrait-locked launcher keeps display rotation 0 while the emulator is turned on its side, and `POST /api/orientation` locks the display rotation without turning the emulator. The frames do not carry the display rotation, so scrcpy input reads it with `dumpsys window displays` at the start of each tap, swipe or touch sequence and keeps it until the sequence's last pointer goes up, so one gesture never spans two coordinate spaces. A failed read falls back to assuming that the display follows the frame [observed: `createScrcpyControls` in `src/grpc-session.ts`]. A `wm size` override still scales scrcpy touches by the panel size rather than the display's.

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

## Live camera socket (`/ws/camera`)

> **Status of this section.** This contract is planned and not built yet. It follows [LLP 0030](0030-serve-emu-live-camera.decision.md), which is `Draft`. It is fixed enough that the serve-emu feed engine and the socket transport can be written in parallel. Points that are not decided are in [Camera contract open points](#camera-contract-open-points). The route, the authorization, and the message names copy the `/ws/microphone` socket of the unmerged Android microphone stack.

`/ws/camera` carries live browser frames to the cameras of one emulator. It also pushes camera status to the browser. It is separate from the video `/ws`. It needs no stream session, so it never starts video capture.

### Route and authorization

| Host                   | Path                                                                     |
| ---------------------- | ------------------------------------------------------------------------ |
| serve-emu (standalone) | `/ws/camera`                                                             |
| serve-emu middleware   | `<mount>/ws/camera`                                                      |
| Expo Device Hub        | `<Hub base path>/vendor/serve-emu/ws/camera` (`${EMU_PREFIX}/ws/camera`) |

- The optional query `?device=<serial>` selects the emulator. Without it, serve-emu uses the selected device, or the only online device. With more than one online device and no selection, serve-emu refuses the socket. `/ws/microphone` uses the same rule.
- serve-emu applies the same checks as for `/ws` and `/ws/microphone`. With a session token, the upgrade must present the token as `Authorization: Bearer <token>` or as the subprotocol `serve-emu.token.<token>`. serve-emu does not accept a token in `?token=` (`upgradeHasSessionToken` in `src/session-token.ts`). A browser upgrade must also pass the mutation `Origin` check (`isAllowedMutationOrigin` in `src/origin-policy.ts`).
- The Hub registers `${EMU_PREFIX}/ws/camera` with `gatedSocket`. Its handler calls `scopeEmuRequest`, then `router.authorizeUpgrade`, then the camera attach of the router. It never calls `router.ensure`, so no video session starts.
- The router checks the token again when it attaches the socket, and closes a socket without the token. So a host that skips `authorizeUpgrade` fails closed.

The standalone server refuses some upgrades before the upgrade:

| Condition                     | HTTP status |
| ----------------------------- | ----------- |
| No token, or a wrong token    | 401         |
| Origin not allowed            | 403         |
| No online device              | 503         |
| The device is not an emulator | 409         |

A refusal after the upgrade sends one `error` message and then closes the socket. A missing token is the exception: it gets no `error`.

| Condition                                | Close code | Close reason                       |
| ---------------------------------------- | ---------- | ---------------------------------- |
| No token, or a wrong token               | 1008       | `Unauthorized` (no `error` sent)   |
| Origin not allowed                       | 1008       | `forbidden origin`                 |
| The device cannot be resolved            | 1008       | `device unavailable`               |
| The device is not an emulator            | 1008       | `camera needs an Android emulator` |
| serve-emu or the emulator stops          | 1001       | `shutdown`                         |
| An unexpected server error during attach | 1011       | `camera unavailable`               |

While serve-emu resolves the device, it keeps the messages that arrive early. It keeps at most 16 text messages, and it never drops a `stop`. It keeps only the newest binary message. After the attach, it handles them in order.

### Binary messages, client to server

- One binary message is exactly one complete JPEG file. There is no header.
- Why there is no header: the socket is bound to one emulator when it opens, so a frame needs no device ID. (The iOS control socket adds a device ID because one socket serves many simulators.) The WebSocket message boundary gives the length. The `/ws/microphone` header carries the sample rate, and a JPEG needs no equivalent.
- The largest binary message is `MAX_CAMERA_WS_FRAME_BYTES` = 2 MiB. A larger message closes the socket with 1009 (`message too large`). Bun's `maxPayloadLength` applies to the whole server, so it must be larger than the limit of every socket kind. Each socket kind then closes its own oversize message with 1009. `/ws/microphone` uses the same pattern.
- A frame should be 1280×960 (4:3). In portrait (physical rotation 0 or 2), the browser draws the subject into the left 720×960 region. In landscape (rotation 1 or 3), it draws the full frame. See [LLP 0030](0030-serve-emu-live-camera.decision.md#portrait-crop).
- serve-emu checks only that the message is not empty, starts with `FF D8`, and ends with `FF D9`. It never decodes the frame. A message that fails the check gets an `error` with the code `bad-frame`. The socket stays open, and the picture does not change.
- serve-emu applies a frame only from the socket that owns the feed (see `start`). A frame from another socket gets an `error` with the code `not-owner`, at most once per second for each socket. serve-emu drops that frame.
- The latest frame wins. serve-emu keeps at most one waiting frame for each emulator and sends at most one reload at a time ([LLP 0030](0030-serve-emu-live-camera.decision.md#feed-engine-rules)). A newer frame replaces the waiting frame.

The client must:

- Send at most 15 frames per second.
- Skip a frame while the `bufferedAmount` of its socket is more than 512 KiB (the iOS value). So the browser hop holds about one frame at most.
- Stop the encode while `camera.inUse` is `false`, and start it again when `inUse` becomes `true`.
- Stop the encode when it receives `camera-stopped`, or a `camera-status` with `owner: false`.

### Text messages, client to server

A text message is one JSON object. The largest text message is 4 KiB in UTF-8. A larger message closes the socket with 1009. A message that is not valid JSON, or that has an unknown `type`, gets an `error` with the code `bad-message`. The socket stays open.

| Message                                                | Effect                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{"type":"start"}`                                     | This socket becomes the owner of the feed, and the source becomes `browser`. The previous owner gets `camera-stopped` with `replaced`. The previous picture stays until the first valid frame. It fails with `live-unsupported` or `relaunch-required` when the emulator cannot do it. |
| `{"type":"stop"}`                                      | Disable. The source becomes `placeholder`. If another socket owns the feed, that socket gets `camera-stopped` with `stopped`. The socket that sent `stop` stays open.                                                                                                                  |
| `{"type":"select-source","source":<CameraSourceSpec>}` | The source changes to `source`. An owner gets `camera-stopped`: `stopped` for `placeholder`, and `replaced` for the other kinds. The socket that sends this message does not become an owner.                                                                                          |

`CameraSourceSpec` is one of these values:

| Value                                | Meaning                                                                                 |
| ------------------------------------ | --------------------------------------------------------------------------------------- |
| `{"kind":"placeholder"}`             | serve-emu's "no image set" test card.                                                   |
| `{"kind":"image"}`                   | The image from `POST /api/camera/image`. It fails with `no-image` when no image is set. |
| `{"kind":"video"}`                   | The stored video file. It fails with `no-video` when no video is stored.                |
| `{"kind":"webcam","id":"<host id>"}` | A host webcam. The ID comes from `GET /api/camera/webcams`.                             |

`browser` is not a `CameraSourceSpec`. Only `start` selects it, because the browser source needs a socket that sends frames.

Each source change, from a socket or from HTTP, sends a `camera-status` to every open camera socket of that emulator.

When the socket of the owner closes, the source becomes `placeholder`, if that socket is still the owner. This has the same effect as `stop`.

### Text messages, server to client

| Message                                                                | When                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{"type":"camera-status","camera":<CameraStatus>,"owner":<boolean>}`   | Once after the attach. Then after each change of `source`, the owner, `streaming`, `inUse`, `activeCameras`, `physicalRotation`, `relaunchRequired`, or `liveSupported`. `camera` is the same object as in `GET /api/camera`. `owner` is `true` only for the socket that owns the feed.                                                                                   |
| `{"type":"camera-stopped","reason":"replaced"\|"stopped"\|"shutdown"}` | To the owner when it loses the feed. `replaced`: another source or socket took the feed. `stopped`: a Disable (`stop`, a `placeholder` selection, or the same change over HTTP). `shutdown`: serve-emu or the emulator stops, and the server then closes the socket with 1001. After `replaced` or `stopped`, the socket stays open and continues to get `camera-status`. |
| `{"type":"error","error":"<text>","code":"<code>"}`                    | A message failed. The socket stays open, except for the refusals above.                                                                                                                                                                                                                                                                                                   |

The error codes are `bad-message`, `bad-frame`, `not-owner`, `live-unsupported`, `relaunch-required`, `no-image`, `no-video`, `reload-failed` (the emulator refused a reload, and the previous picture stays), and `unavailable` (any other server failure). `error` is text for people. A client acts only on `code`.

Two differences from `/ws/microphone` are deliberate:

- A new camera socket does not claim the feed. `start` claims it. So the Hub can keep one socket open for status and not take the feed from another tab.
- `stop`, `replaced`, and `stopped` do not close the camera socket, because the socket is also the status channel.

### Close codes

| Code | Meaning                                             |
| ---- | --------------------------------------------------- |
| 1000 | The client closed the socket.                       |
| 1001 | serve-emu or the emulator stops (`shutdown`).       |
| 1008 | Refused: token, origin, device, or not an emulator. |
| 1009 | A message is larger than its limit.                 |
| 1011 | An unexpected server error during attach.           |

## Camera HTTP API

The existing camera routes stay. They get new fields and a second camera mode. The `/ws/camera` socket and the HTTP routes act on the same feed engine.

### `GET /api/camera`

The response is `{ "ok": true, "camera": <CameraStatus> }`. The existing fields keep their names, types, and meanings: `serial`, `supported`, `wiredAtLaunch`, `launchArgs`, and `feeds`. These fields are new:

| Field              | Type                                                                   | Meaning                                                                                                                                                          |
| ------------------ | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`             | `"environment"` \| `"imagefile"` \| `null`                             | How the cameras of the running emulator are wired, from `hardware-qemu.ini`. `null` when the feed of serve-emu is not the camera source.                         |
| `liveSupported`    | boolean                                                                | The emulator version supports `environment` mode (36.6.11 or later), and no reload returned `UNIMPLEMENTED`.                                                     |
| `relaunchRequired` | boolean                                                                | `true` when `mode` is `"imagefile"` and `liveSupported` is `true`. A relaunch from serve-emu or the Hub enables the live sources.                                |
| `source`           | `"placeholder"` \| `"image"` \| `"video"` \| `"browser"` \| `"webcam"` | The current source. In `imagefile` mode, it is `image` when a facing has an image, and `placeholder` when no facing has one.                                     |
| `webcamId`         | string \| `null`                                                       | The host webcam ID when `source` is `"webcam"`. Otherwise `null`.                                                                                                |
| `streaming`        | boolean                                                                | `true` while `source` is `"browser"`, a socket owns the feed, and serve-emu applied a frame less than 2 s ago.                                                   |
| `inUse`            | boolean \| `null`                                                      | `true` when an app has camera 10 or 11 open (`dumpsys media.camera`). `null` when serve-emu could not read it.                                                   |
| `activeCameras`    | `{ "cameraId": string, "facing": "back" \| "front" }[]`                | The cameras that apps have open. Camera ID `"10"` is `back`, and `"11"` is `front`. The list is empty when no app uses a camera, or when `inUse` is `null`.      |
| `physicalRotation` | `0` \| `1` \| `2` \| `3` \| `null`                                     | The physical rotation of the emulator in quarter turns, numbered as in [Touch coordinates in gRPC mode](#touch-coordinates-in-grpc-mode). `null` when not known. |

- In `environment` mode, `launchArgs` is `["-camera-back", "environment", "-camera-front", "environment"]`. A launch that serve-emu does not own also needs `environment.ini` with `version = 1` in the AVD directory.
- In `environment` mode, there is one image for both facings. Both `feeds[]` entries report it, with the same `digest`.
- A client must accept a response without the new fields, from an older serve-emu. It uses these values: `mode: null`, `liveSupported: false`, `relaunchRequired: false`, `source` from `feeds[]`, `webcamId: null`, `streaming: false`, `inUse: null`, `activeCameras: []`, and `physicalRotation: null`.

### Still-image routes

`GET`, `POST`, and `DELETE /api/camera/image?facing=back|front` keep their request and response shapes. The body of `POST` is still a PNG of at most 32 MB.

| Route                      | `imagefile` mode (as on `main`) | `environment` mode                                                                                                              |
| -------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/camera/image`    | The image of `facing`.          | The one image. serve-emu accepts `facing` and ignores it.                                                                       |
| `POST /api/camera/image`   | Sets the image of `facing`.     | Sets the one image for both facings and selects the `image` source. An owner of the feed gets `camera-stopped` with `replaced`. |
| `DELETE /api/camera/image` | Clears the image of `facing`.   | Clears the one image. If the source is `image`, it becomes `placeholder`. Other sources do not change.                          |

An old client that sets one facing continues to work in both modes. In `environment` mode, the other facing shows the same image ([LLP 0030](0030-serve-emu-live-camera.decision.md#one-feed-for-both-cameras)).

### New routes

| Route                     | Body and response                                                                                                                                                                                                                                                                                      |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PUT /api/camera/source`  | Body: one `CameraSourceSpec` as JSON. Response: `{ "ok": true, "camera": <CameraStatus> }`. It has the same effect as `select-source`. A `browser` kind or a bad body returns `400`. `live-unsupported`, `relaunch-required`, `no-image`, and `no-video` return `409`. A refused reload returns `502`. |
| `GET /api/camera/webcams` | Response: `{ "ok": true, "webcams": [{ "id": string, "name": string }] }`, from `emulator -webcam-list` or gRPC `getHostCameras`. The list is empty when the host has no webcam.                                                                                                                       |

### Camera contract open points

1. **Video upload.** The route that stores a video file for `{"kind":"video"}` is not defined. The video PR defines it. Until then, `select-source` with `video` returns `no-video`.
2. **Physical rotation.** How serve-emu reads `physicalRotation` is not decided ([LLP 0030](0030-serve-emu-live-camera.decision.md), open question 2). Nobody tested whether rotation 2 crops like rotation 0.
3. **Poll rate.** The `dumpsys media.camera` poll runs at 1 Hz while a camera socket is open. A faster poll shortens the delay before the first frame. The detection PR can change the rate.
4. **Owner timeout.** An owner that stays connected but sends no frames keeps the feed. `streaming` becomes `false` after 2 s, but the source does not change. iOS detaches the feed after a timeout. Decide whether Android does the same.
5. **Frame cap.** 2 MiB is a proposal. The transport PR can change it if a measurement gives a reason.
6. **Error codes in HTTP responses.** The HTTP routes use the existing `ApiErrorCode` values (`invalid_request`, `conflict`, `downstream_failure`). The camera reason is only in the error message. Decide whether the body needs a camera code field.

# LLP 0008: Streaming and control protocol reference

**Type:** Spec
**Status:** Active
**Systems:** ServeEmu
**Author:** Imported from expo/serve-emu in #78 (original authors are in that repo)
**Date:** 2026-09-09
**Revised:** 2026-10-02 (moved into the LLP corpus from `packages/serve-emu/packages/serve-emu/docs/protocol.md`; links and paths updated); 2026-10-17 (upgrade checklist revalidates the omitted server-default arguments); 2026-11-25 (touch coordinates in gRPC mode follow the frame's and the display's rotations; Claude Code, directed by Illia Panasenko); 2026-12-07 (AIM compositor subscription and scrcpy control)
**Related:** LLP 0009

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

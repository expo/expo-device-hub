# LLP 0002: WebRTC architecture

**Type:** Explainer
**Status:** Active
**Systems:** ServeSim
**Author:** Imported from expo/serve-sim in #79 (original authors are in that repo); later edits by Gabe Debes
**Date:** 2026-09-23
**Revised:** 2026-10-02 (moved into the LLP corpus from `packages/serve-sim/packages/serve-sim/docs/webrtc-architecture.md`; links and paths updated); 2026-12-19 (Claude Code, directed by Brent Vatne: a transport retry shows "Reconnecting…" over the last frame)
**Related:** LLP 0001

> File paths such as `src/…` are relative to `packages/serve-sim/packages/serve-sim`, unless the text gives a path from the repository root.

This document describes the current implementation and the planned direction as of September 2026.

## Scope

`serve-sim` exposes one or more booted Apple simulators to a browser. It owns:

- Simulator discovery and lifecycle commands.
- IOSurface screen capture.
- MJPEG, AVCC/H.264, and WebRTC video delivery.
- HID input, screen metadata, accessibility, DevTools, and simulator tools.

The deployment environment is trusted. Authentication and authorization are
outside this design. Recording is independent of the WebRTC transport and
consumes owned captured frames alongside it. The capture and recording paths
are documented in [Video pipeline and recording](0001-serve-sim-video-pipeline.explainer.md).

## Decisions

1. WebRTC carries video only.
2. The existing helper WebSocket is the canonical input and metadata channel.
3. HTTP video remains available for compatibility, automation, and multiple
   viewers.
4. Multiple WebRTC viewers can share one simulator capture session.
5. SDP offer setup is serialized, but established peer sessions coexist.
6. All transports reuse the same SimulatorKit IOSurface capture session.
7. WebRTC stays opt-in for the bundled preview while its operational behavior is
   being validated on the target macOS VMs.

## Why WebRTC exists

AVCC over HTTP is efficient and low-latency when VideoToolbox can encode H.264.
The hosted macOS VMs may not expose that encoder. MJPEG works there, but consumes
substantially more CPU and bandwidth for a moving native-resolution simulator.

The bundled WebRTC implementation adds software VP8/VP9 encoding and provides:

- Congestion control and bandwidth estimation.
- Receiver jitter buffering and packet-loss recovery.
- Browser-native video decode and presentation.
- Direct, STUN-derived, or TURN-relayed media paths.

For a same-host browser, HTTP can remain as good as or better than WebRTC. The
main WebRTC use case is an interactive simulator viewed across a real network,
especially from a VM without usable H.264 hardware encoding.

An HTTP tunnel carries SDP signaling but does not automatically carry WebRTC
media. Remote deployments that cannot establish a direct candidate pair need a
working TURN server.

## Current architecture

```text
simMiddleware / serve-sim CLI
  |
  +-- preview config: preferred transport, codec, ICE servers
  +-- /helper/<udid>/stream.mjpeg
  +-- /helper/<udid>/stream.avcc
  +-- /helper/<udid>/webrtc/offer + /close
  +-- /helper/<udid>/ws
          |
          v
DeviceSession (one per UDID)
  +-- NativeCapture
  +-- NativeHid
  +-- HTTP stream handlers
  +-- WebRTC signaling handlers
  +-- WebSocket input and screen-config fan-out
          |
          v
CaptureEngine
  +-- FrameCapture (callbacks + IOSurface seed poll -> CVPixelBuffer)
  +-- MJPEG consumers
  +-- AVCC consumers
  +-- WebRTCPublisher consumer
  +-- native-frame mailbox -> hardware H.264 recorder -> MP4 + manifest
          |
          v
WebRTCPublisher (LiveKit WebRTC framework)
  +-- active peer registry and serialized SDP offer setup
  +-- ICE gathering
  +-- codec preference and H.264 capability probe
  +-- pre-encode resolution scaling and pixel-buffer conversion
  +-- latest-frame pacing at the configured frame rate
  +-- one shared H.264 encoder behind per-peer proxies; VP8 remains per-peer
```

The browser has three rendering paths:

| Mode   | Server endpoint       | Browser surface        | Control   |
| ------ | --------------------- | ---------------------- | --------- |
| MJPEG  | `/stream.mjpeg`       | `<img>`                | WebSocket |
| AVCC   | `/stream.avcc`        | WebCodecs + `<canvas>` | WebSocket |
| WebRTC | `/webrtc/offer` + RTP | `<video>`              | WebSocket |

### Capture and frame flow

`FrameCapture` registers private SimulatorKit screen callbacks on every display
descriptor and follows the authoritative active display on foldable devices.
A 60 Hz IOSurface seed poll
catches changes when virtualized SimulatorKit callbacks arrive below the display
cadence, while seed checks avoid duplicating unchanged frames. The poll is not a
capture-rate ceiling: callbacks still deliver prompt unique changes between poll
ticks. Capture also maintains a fixed 5 fps idle floor. Every frame has a host
monotonic capture timestamp.

`CaptureEngine` fans owned frames out to bounded consumers. Recording keeps
one native-size snapshot in a latest-frame mailbox; viewers receive a separate
scaled buffer. A slow encoder cannot build an unbounded capture
backlog. `ViewerFrameResizer` scales accepted frames to the shared canvas on its
own queue, with the picture at the top-left corner (LLP 0001, Viewer frame
placement). `WebRTCPublisher` retains the newest resized
frame and uses one pump as the only configured FPS controller. A fresh frame goes out when it
arrives while the pump's token bucket, refilled at 1.5 times the configured rate, has a token.
Without a fresh frame, the pump resubmits the retained buffer with fresh presentation
timestamps at the configured rate; new captures replace it without building a backlog. The libwebrtc
source adapter uses a 1,000 FPS safety ceiling and RTP senders have no additional
FPS cap, avoiding independently phased frame droppers. The publisher only accepts
frames while at least one peer is connected. Its shared video source fans each
submission out to every peer connection. H.264 proxies deduplicate by frame
timestamp and use one VideoToolbox encoder; each peer retains its own sender,
bitrate estimate, and packet stream. VP8 fallback retains per-peer encoders.
The recording uses a separate hardware H.264 session at native resolution. See
[Video pipeline and recording](0001-serve-sim-video-pipeline.explainer.md) for why this encode is
independent of viewer settings.

Only a known inactive integrated panel on a two-display Duo uses the 5 fps
keepalive. The main capture's CoreDevice election is shared with panel captures;
no additional CoreDevice polling is added. Observations older than one second,
unavailable/ambiguous elections, ordinary devices and active panels retain normal
publisher cadence even when their pixels are identical. Activity changes are
propagated even when the surface seed did not change. This avoids spending the
VM encoder budget on the inactive panel without slowing a motionless active UI.
Explicit publisher keyframe requests bypass the inactive limit. Browser PLI reaches
the encoder through libwebrtc on the next source submission, so an inactive panel's
PLI recovery can wait up to the 200 ms keepalive interval. [observed: `Sources/SimNative/CoreDeviceDisplayInfo.swift`,
`ActiveDisplayObservation`; `Sources/SimNative/FrameCapture.swift`, `updateDisplayInfo(_:)`;
`Sources/SimNative/WebRTCPublisher.swift`, `sendFrame(_:timestamp:panelActive:)`;
`Sources/StreamingPolicy/PanelFrameCadence.swift`]
Shared H.264 senders, including fixed Duo panels, use `maintainResolution`: the
shared resolution policy follows bitrate, and libwebrtc can reduce frame rate
when its encode-overuse detector observes overload. The bounded shared encoder
replaces pending work when it cannot keep up. Root device feeds keep their
existing sender and repeat policies. [observed:
`Sources/SimNative/WebRTCPublisher.swift`, `drainFramePump(generation:chained:)`,
`applySenderParameters(to:)`; `Sources/StreamingPolicy/PanelFrameCadence.swift`]

Fixed Duo panel captures poll IOSurface seeds at 120 Hz while the root capture
keeps its 60 Hz poll. Unchanged seeds still skip snapshots, and the static capture
floor remains 5 fps. This does not change the publisher's configured output rate.
[observed: `Sources/SimNative/FrameCapture.swift`, `startSurfacePoller()`;
`Sources/StreamingPolicy/WebRTCFrameRatePolicy.swift`]

Fixed Duo H.264 panel publishers request default rate control when the startup
H.264 capability probe reports an encoder ID beginning with `paravirtualized:`.
The request stays fixed for that publisher, including session rebuilds, instead
of depending on whether an early low-latency frame triggers fallback. Root
feeds and fixed panels with a missing or non-paravirtualized probe keep the
low-latency request and its existing fallback after creation or encoding failure.
Per-peer `maintainResolution` adaptation is unchanged. [observed:
`Sources/StreamingPolicy/WebRTCH264RateControlPolicy.swift`;
`Sources/SimNative/WebRTCPublisher.swift`, initializer and `applySenderParameters(to:)`;
`Sources/SimNative/H264Encoder.swift`, initializer, `rebuildSession()` and `encode(_:forceKeyframe:)`]

The pump is hardened against hostile host timing, because a production trace
showed it silently degrading to sends on capture arrivals only, with no
repeats, on a virtualized macOS VM (forwarded ≈ offered instead of ~60/s):

- Each chain tick is armed as a strict, zero-leeway `DispatchSourceTimer`, which
  opts out of the timer coalescing that stretched `asyncAfter` wake-ups. At most
  one timer is pending at a time, so a replacement chain cannot race a zombie.
- A repeat is planned from the last send, and the bucket holds at most two
  tokens, so a stall never drains a catch-up burst. Consistently late timers
  therefore lower the repeat rate a little, not the rate of fresh frames.
- Arrivals watch chain liveness. If a scheduled pump has not ticked for four
  intervals, the next capture arrival restarts the chain under a fresh
  generation. Restarts are counted and exposed as `pumpRestarts` in
  `/webrtc/stats`; a nonzero value means the host starved or dropped timers.
- The publisher holds a `latencyCritical` `ProcessInfo` activity while it
  exists, so macOS does not apply App Nap-style throttling to the detached
  daemon.

The sender stamps the playout-delay extension as min 0 / max 0 by default:
every frame renders as soon as it arrives. `SERVE_SIM_WEBRTC_PLAYOUT_MAX_MS`
raises the max for a deployment, letting the receiver absorb arrival jitter —
encode-time spikes, transatlantic wobble — instead of rendering it as stutter.
Changing the default is a viewer-visible latency decision and waits on
tap-to-pixel measurements.

The WebRTC publisher is created lazily on the first offer. Its frame consumer
currently remains attached until the device capture session stops, but sending
a frame while no peer is active exits before conversion or encoding.

### Signaling lifecycle

1. The browser creates a receive-only video transceiver and gathers ICE.
2. It POSTs an SDP offer, session ID, codec preference, and ICE configuration. For
   H.264 the posted offer has its `profile-level-id` level byte raised to 5.2; the
   browser's own local description is left as built. Browsers advertise Level 3.1
   whatever they can decode, and libwebrtc builds its encoder from the level in this
   offer, producing no frames at all past that level's frame size. This is SDP
   munging, not negotiation: `level-asymmetry-allowed=1` lets the two directions
   differ, it does not license sending above what the peer said it decodes. It rests on
   measurement — Chrome and Safari both decode a 1206x2622 stream while advertising 3.1 —
   not on the fallback ladder: a decoder that limps rather than stops never trips it, and
   intermittent decoding resets the watchdog indefinitely.
3. Native creates a peer connection for that session, applies codec preferences,
   gathers ICE, and returns a complete SDP answer.
4. The session joins the active peer registry. The publisher starts accepting
   frames when the first peer reaches `connected`.
5. Browser unmount, codec replacement, timeout, or transport failure POSTs the
   session ID to `/webrtc/close`.
6. Native closes orphaned signaling or unconnected sessions after a deadline
   without affecting other peers.

The publisher negotiates one offer at a time because ICE gathering mutates
delegate state asynchronously. A concurrent offer receives `409` and retries;
an already established viewer does not block a new offer.

Signaling is currently non-trickle. Browser and native each wait up to three
seconds for ICE gathering. This keeps the protocol small but increases startup
time and can miss a slow TURN candidate.

### Failure policy

Codec fallback and transport recovery are distinct:

- A connected peer that exposes a video track but cannot decode its first frame
  advances the codec ladder.
- Signaling, ICE, connection, and track-ending failures retry the same codec with
  bounded exponential backoff.
- A busy response waits for the current offer negotiation to finish. Every retry
  gets a fresh HTTP signaling timeout.
- An explicit signaling rejection is terminal and is shown to the user.

What the viewer sees follows the same split. While a transport retry is pending,
the preview shows the last frame in an image in place of the video, dims it, and shows
"Reconnecting…"; the retry's message goes to the console, not the screen. A codec
failure is shown the same way while the next codec is tried. When every codec has
failed in a session with no HTTP fallback, the preview shows that no video arrived,
with a Reload button, while the ladder restart keeps trying; a stream that plays
clears it. That failure belongs to the feed that had it, the flat feed or one Duo
panel, and the restart runs only while that feed is on screen, so it never
restarts the one being watched. The Duo panels share one codec, so a hidden
panel's step to the next codec still reconnects both. A final WebRTC failure, or an error from the HTTP paths, shows its
message with a Reload button. Before the first frame the preview shows
"Connecting…". In Duo the stream views are hidden texture sources, so the 3D model
draws the same overlays for the displayed panel, including its HTTP errors, and the panels
don't hold the last frame: the 3D scene keeps its own last texture [observed: `retryTransport` in
`src/client/hooks/use-webrtc-stream.ts`, `streamPhase` in
`src/client/simulator/stream-phase.ts`, `StreamPhaseOverlay` in
`src/client/simulator/stream-phase-overlay.tsx`, `duoPanelStatus` in
`src/client/components/duo-panel-streams.tsx`, `exhaustedFeeds` in
`src/client/client.tsx`, `createFrameKeeper` in
`src/client/simulator/video-frame-capture.ts`, `currentSource` in
`src/client/simulator/duo-scene.ts`]. An image, not the video's
`poster`: Chrome paints a sourceless video with a poster black once a scrim
covers it [observed: headed Chrome on macOS, 2026-12-19]. The frame is copied
while the stream plays, at most once a second, and encoded only when the stream
goes: once its peer connection closes, Chrome paints the video black by the next
animation frame, before React's effect cleanup could read it [observed: headless
Chrome against a booted Simulator, 2026-12-19].

The current codec ladder is H.264 -> VP8 -> VP9 when H.264 was requested, and
VP9 -> VP8 when VP9 was requested. Native can also prefer VP8 when its H.264
runtime probe fails.

## WebSocket control decision

WebRTC data-channel input was removed intentionally. The preview already keeps
the helper WebSocket open because it carries screen size and orientation updates.
Using both channels for HID introduced a handover point where `begin` could be
sent on WebSocket and `move` or `end` on the data channel. Each channel is
ordered independently, but their combined delivery order is undefined.

Keeping WebSocket control gives us:

- One ordered path for every gesture and hardware-button sequence.
- Existing reconnect and bounded queue behavior.
- Screen metadata on the same control connection.
- The same behavior in MJPEG, AVCC, and WebRTC modes.
- No native WebRTC-to-Node callback queue on a libwebrtc thread.

A data channel should only be reconsidered if measured WebSocket latency is a
material problem and WebRTC can replace the entire helper control socket. A
partial migration is not worth the extra lifecycle and ordering complexity.

Every viewer owns a WebSocket, and all sockets have equal control access. Input
is dispatched in arrival order with no exclusive-controller lease. Messages are
ordered within one viewer's socket; operations from different viewers can
interleave, so two people dragging at exactly the same time still contend for
the simulator's single synthetic touch surface.

## Current constraints

- H.264 capture and encoding are shared across viewers, but outgoing bandwidth
  still grows with the number of peers. VP8 fallback retains per-peer encoders.
- There is no configured WebRTC peer limit or cross-viewer control arbitration.
- No automatic fallback from unreachable WebRTC media to HTTP video.
- H.264 encode size is bounded by the negotiated level's frame size. A peer that
  advertises Level 3.1 is scaled to fit, and an explicit `--max-dimension` is clamped the
  same way, because exceeding the level yields no picture rather than a bigger one.
- The level bound models frame size only, not the level's macroblock rate. A 3.1 session at
  60 fps is over that rate on paper; measured sessions encode anyway, so nothing clamps for
  it.
- Raising the posted offer's level moves the bound rather than removing it: a peer is still
  clamped to the level the answer settles for the chosen payload. With level asymmetry, as
  browsers offer, that is the offer's level.
- VP8-only sessions use the shared canvas without an H.264 level bound. When an H.264 peer
  joins, its negotiated level bounds the canvas for all viewers.
- The level itself is not reported; the stats carry the source size and the ceiling applied
  to it, which is what the panel names the downscale from.
- The encode settings are session-wide, so a second viewer's picker can read higher than the
  size the session is actually running. The panel names the runtime cause, never that setting.
- Signaling URLs are derived from the MJPEG URL rather than advertised directly.
- Encoder resolution, frame rate, and target bitrate are shared across viewers;
  one viewer changing them affects every peer attached to that simulator.
- There is no process-wide resource budget across several software-encoded
  simulators.
- External `simctl shutdown` is detected by state/grid polling rather than a
  dedicated device lifecycle observer.
- WebRTC sender, capture, and viewer-resize counters are available through
  `/webrtc/stats`; direct capture-copy latency is not yet reported separately.
- The LiveKit framework is linked into the main native addon, so HTTP-only users
  also carry the framework.
- The native publisher combines session state, SDP processing, ICE, codecs,
  frame conversion, and pacing in one file.

These are limitations to plan around, not reasons to replace the current frame
capture or WebRTC media path.

## Target architecture

```text
DeviceRegistry
  |
  +-- DeviceRuntime (one per UDID)
        +-- SimulatorLifecycleMonitor
        +-- InputDispatcher <- WebSocket control
        +-- FrameSource
              |
              v
            FrameHub
              +-- MjpegTransport
              +-- AvccTransport
              +-- WebRtcSessionManager -> NativePeerSession[]
              +-- NativeVideoRecorder

MediaPolicy -> MediaCapabilities -> Browser VideoTransportController
```

### Server responsibilities

`DeviceRuntime` should compose capture, input, metadata, and device lifecycle.
It should not implement transport-specific signaling.

`FrameSource` should only own SimulatorKit capture. `FrameHub` should own latest
frame replay and explicit demand-based subscriptions. HTTP encoders, WebRTC, and
recording should be sibling consumers.

`WebRtcSessionManager` should own the peer registry, serialized signaling
lifecycle, typed close reasons, reconnect generations, and native peer handles.
`DeviceSession` should delegate WebRTC routes to it.

The native boundary should eventually expose typed session operations and state:

```ts
createWebRtcSession(request): Promise<{
  answer: RTCSessionDescriptionInit;
  sessionId: string;
}>;
closeWebRtcSession(sessionId: string): Promise<void>;
onWebRtcState(sessionId, state, details): void;
```

The native implementation can then be split by responsibility without changing
the media hot path:

- Peer/session lifecycle and delegates.
- SDP and ICE helpers.
- Codec capability and selection.
- Frame pacing and pixel-buffer adaptation.

### Client responsibilities

The browser should have one transport-neutral controller with explicit states:

```text
idle -> negotiating -> connecting -> playing
                    -> reconnecting -> playing
                    -> failed
                    -> closed
```

`MjpegTransport`, `AvccTransport`, and `WebRtcTransport` should implement the
same lifecycle contract. `SimulatorView` should render the selected surface and
handle input, but should not infer video ownership from the presence of an input
callback.

A future capability document should expose API version, explicit endpoint URLs,
available transports, runtime codecs, operational WebRTC viewer limits, and
negotiated session details. The browser should prefer WebRTC when configured, retry
transport failures independently from codec failures, and optionally fall back
to HTTP when the network cannot establish WebRTC media.

## Migration plan

### Current hardening

- Keep WebSocket as the sole control path.
- Separate external input from external MJPEG frame routing.
- Restrict codec fallback to connected first-frame decode failures.
- Retry transport failures with the same codec.
- Give every busy-retry offer a full signaling deadline.
- Release established sessions with an unload-safe close beacon.
- Preserve shared capture while giving every WebRTC peer an independent
  lifecycle.

### Next

- Extract browser transport state from the main preview component.
- Extract a TypeScript `WebRtcSessionManager` from `DeviceSession`.
- Report structured connection state.
- Add a proactive simulator shutdown signal that closes every media transport.
- Extend real macOS integration coverage for VP8 fallback, two live viewers,
  recording under load, and independent peer cleanup.

### Later, when required

- Add HTTP fallback after repeated ICE/transport failures.
- Add trickle ICE for faster startup and slow TURN discovery.
- Add resource profiles or a process-wide software-encoding budget.
- Split the native publisher into testable units.
- Consider an SFU or encoded-frame relay if concurrent viewer counts make
  per-peer software encoders too expensive.
- Consider optional WebRTC packaging only if installed size becomes material.

## Validation matrix

The stable transport should be exercised against:

- Same-host direct candidates.
- LAN direct or server-reflexive candidates.
- TURN-only connectivity.
- H.264-capable hosts and VP8-only VMs.
- Browser unmount during signaling.
- Peer failure after decoded video has started.
- Two viewers connecting concurrently, then closing independently.
- Viewers negotiating different codecs against the shared frame source.
- Two simulators software-encoding concurrently.
- External simulator shutdown while multiple viewers are connected.
- HTTP and WebRTC viewers running side by side.

The useful operational signals are negotiated codec, candidate-pair type, RTT,
packet loss, actual bitrate, encoded/sent/dropped frames, encode duration, and
the final close reason.

## Browser playback permission

Duo presents recovery in a translucent card, keeping the model visible and its video texture sources mounted [observed: playback overlay in `simulator-view.tsx`].

Safari can reject autoplay because of its website preference or the viewer's Low Power Mode. The preview observes the owned video's play promise and pause/playing events, then presents a Start live view control above the Simulator input layer. Its click calls `video.play()` synchronously and never becomes a device touch. Connection errors take priority over the playback prompt. A rejected retry retains the control; a retired video's late promise cannot alter the new view [observed: `src/client/simulator/video-playback.ts`, `src/client/simulator/simulator-view.tsx`].

Playback permission does not require changing Safari preferences, disabling Low Power Mode, or replacing the WebRTC peer [observed: the recovery control calls only the owned video's `play()`].

Duo keeps its video texture sources in an invisible container. Its visible model owns a separate portal target for playback recovery. Only the active panel renders a control there, and its click starts both attached panel videos in the same gesture. A video can clear its playback prompt as soon as it unpauses, even if it is waiting for frames. The single-stream and unavailable-scene fallbacks use the same target, keeping video sources mounted when panel ownership changes [observed: `src/client/components/duo-model-view.tsx`, `src/client/components/duo-panel-streams.tsx`, `src/client/simulator/video-playback.ts`, `src/client/client.tsx`].

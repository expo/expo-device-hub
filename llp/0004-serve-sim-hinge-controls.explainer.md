# LLP 0004: Hinge controls and display selection

**Type:** Explainer
**Status:** Active
**Systems:** ServeSim, ServeEmu, Hub, HubClient, HubComponents
**Author:** Imported from expo/serve-sim in #79 (original authors are in that repo); later edits by Szymon Dziedzic, Krystof Woldrich, Gabe Debes
**Date:** 2026-09-23
**Revised:** 2026-12-10 (ordinary iOS retries CoreDevice HID after a legacy fallback; Claude Code, directed by Szymon Dziedzic); 2026-11-17 (the 3D preview moves into `@expo/hub-client/models`, LLP 0019; Claude Code, directed by Krystof Woldrich); 2026-11-17 (the iPhone Duo's matte black borders reflect less; Claude Code, directed by Krystof Woldrich); 2026-11-17 (the model frames an observed physical pose as the flat view does, a press keeps an open mobile keyboard, camera glass is transparent instead of transmissive, and hit tests use a triangle index; Claude Code, directed by Krystof Woldrich); 2026-11-12 (the black glass around a display reflects a quarter of the room; Claude Code, directed by Krystof Woldrich); 2026-11-12 (the reboot pause is not shown to fix the Xcode 27 reboot failure); 2026-11-11 (pose observation pauses during capture reboots, Claude Code, directed by Gabe Debes); 2026-11-06 (the rendered fold settles on its target, a bend error falls back to the flat view, and the scene skips an unchanged Android canvas and ignores a non-finite view; Claude Code, directed by Krystof Woldrich); 2026-11-05 (an emulator without profile metadata gets no 3D model; Claude Code, directed by Krystof Woldrich); 2026-11-05 (settle ambiguous Android sensor readback, Codex gpt-6.1-sol); 2026-11-04 (the foldables bend with the models repository's tighter-fold runtimes, which keep the display's spacing over the hinge; Claude Code, directed by Krystof Woldrich); 2026-11-04 (the 3D scene draws an MJPEG `<img>` on every frame; Claude Code, directed by Krystof Woldrich); 2026-11-04 (Android angle commands and range checks, Codex gpt-6.1-sol); 2026-11-03 (the 3D scene turns its environment so that a device facing the camera does not mirror its brightest panel; Claude Code, directed by Krystof Woldrich); 2026-11-03 (the Hub draws Expo's device models instead of Xcode's, also for the iPhone 18 Pro, Pixel 9 Pro, and Pixel 9 Pro Fold; Claude Code, directed by Krystof Woldrich); 2026-11-03 (the Hub reads the native observation; a Rotate ends at its chosen orientation or after the readback grace); 2026-10-30 (the Hub's 3D stage is capped at the flat Duo's size; Claude Code, directed by Krystof Woldrich); 2026-10-21 (the Hub's 3D preview as a hub-client consumer; hub-client's generic fold contract in LLP 0016; its stage fills the stream area; Claude Code, directed by Krystof Woldrich); 2026-10-16 (ordinary iOS CoreDevice HID routing); 2026-10-13 (native recording and live preview observations); 2026-10-06 (hinge state at startup and the `serve-sim hinge` read, #139); 2026-10-02 (moved into the LLP corpus from `packages/serve-sim/packages/serve-sim/docs/hinge-controls.md`; links and paths updated)
**Related:** LLP 0001, LLP 0016, LLP 0019

> File paths such as `src/…` are relative to `packages/serve-sim/packages/serve-sim`, unless the text gives a path from the repository root.

The iPhone Duo's physical pose combines a **hinge angle** with the device's
orientation. Three shortcuts below the phone select Fully folded, Partially open,
and Fully open. At the top of **Simulator** settings in the Tools sidebar, the
Fold pose dropdown offers those same options plus Laptop and Tent. Hinge angle
and Table Mode follow as standard settings rows, with the decimal angle input
beside the slider. Partially open uses Device Hub's Book pose.
Both control locations share the same pending and confirmed state.

| Pose                  | Hinge angle |
| --------------------- | ----------- |
| Fully folded (Closed) | 0°          |
| Partially open (Book) | 90°         |
| Fully open (Open)     | 180°        |
| Laptop                | 90°         |
| Tent                  | 80°         |

Laptop and Book have the same hinge angle but different physical orientations.
The live slider covers 0–180°, and the numeric input accepts decimal angles.
Changing the angle preserves the current physical orientation, releases Table
Mode, and clears the selected preset. Rotating the device releases Table Mode
after applying the new orientation. Frames still follow the active display and
any orientation restrictions imposed by the foreground app.

The Table Mode toggle controls the simulator's persistent table state. Tent
enables it automatically; the other presets disable it. Its checked state uses
the acknowledged control setting, independently of observed tabletop activity.

## Live pose observation

The live preview uses native observations independently of the successful-command
cache and saved startup state. Screen config retains its command fields for the
CLI and existing clients; the additional `observedDeviceState` object is a full
native snapshot for preview. Once present, omitted fields are unknown and never
fall back to saved commands. Table Mode eligibility uses physical orientation,
independently of an app's screen rotation. Before enabling Table Mode or turning
face-down, a native getter reconciles angle, physical orientation and table state with their latest
successful control sends. A command's value remains eligible until that field has a newer source
sample, including an unknown sample; unrelated fields and delayed delivery do not
revoke it. Observation loss and capture reset clear these temporary values. The
getter reads actor-local state without sensor queries or additional polling. Initial
orientation readback has no source timestamp, so its start/end times bound the read.
If an orientation send overlaps that interval, eligibility stays unknown until a
source sample or another orientation send is strictly after the read ends; buffered
samples inside the interval cannot resolve it. These eligibility values never
become live-preview or recording observations.

Pose subscription setup is optional to video startup. Slow or failed registration
does not block screen/input readiness or capture shutdown; registration completing
after close immediately detaches its listener. Device classification is retained
across reboot so a delayed Duo subscription still attaches its live observer.

A capture reboot pauses pose observation for that device. Suspending capture stops
the producer and keeps its listeners, and a subscription made during the reboot
adds its listener without starting a producer. The next capture start resets the
device and starts one producer for all listeners. So CoreDevice gets no pose
requests for the device while it shuts down, boots and is rearmed. A failed resume
pauses observation again, so after a failed reboot it stays paused until a capture
starts. The pause does not wait for a registration RPC that ignores cancellation;
the next producer waits for it [observed: `suspendDeviceStateObservation` and
`resetForNewCapture` in `CoreDeviceBridge.swift`, `suspendForReboot` and
`resumeAfterReboot` in `CaptureEngine.swift`]. The pause was added because the
capture-reboot e2e test on the Xcode 27 runtime failed in 4 of 5 CI runs before
it. Later data does not show that the observer causes that failure. The first
`simctl spawn` after an iOS 27 boot is slow with or without the observer, and the
failure is more frequent on smaller runners
([LLP 0011](0011-serve-sim-session-startup.explainer.md#boot-is-a-readiness-barrier)).
In one diagnostic run with the pause, a spawn timed out in 1 of 24 reboots with
the observer off and in 0 of 30 with it on [observed: EAS diagnostic run
`01a1cdae`, 2026-11-12]. No run compared the observer with and without the pause
on one runner class, so it is not known whether the pause is still necessary.

Ordinary iOS devices use `DisplayInfoProtocol.displayInfoUpdates`, whose parent
orientation describes physical pose independently of each display's interface
rotation. The motion manager reports no motion-state or spatial stream support
on the tested ordinary iPhone, so the cached device profile selects this producer
instead. Display events have no source timestamp; the observer records receipt
time and retains the same boot/connection fence and cancellation drain. Missing
or unknown pose clears the observation. This adds no screenshot-time query or
orientation polling [observed: `CoreDeviceDisplayState.swift`, `CoreDeviceBridge.swift`;
local iPhone 17 Pro, iOS 27.0, Xcode 27.1 diagnostic run, 2026-11-10].

Cold CoreDevice manager creation runs in one shared task so an unresponsive
service cannot block the bridge actor's listener removal. An ordinary-device registration RPC can ignore cancellation while CoreDevice is
unresponsive. Removing its last listener cancels delivery immediately and leaves
the registration task owning its native state until it returns. A replacement
waits for that task to drain. Once a stream is registered, unsubscribe awaits its
teardown [observed: `removeDeviceStateListener`, `deviceStateRegistered` in
`CoreDeviceBridge.swift`; owned-VM service-pause regression, 2026-11-10].

Local controls preview their requested pose while pending. After acknowledgement,
the preview stays until native state matches or 500 ms elapses. Native display ID
owns panel and input routing as soon as the command queue drains. Late native
Laptop/Tent state initializes camera framing unless a local control already chose
it. An externally observed preset uses physical preset framing independently of
app rotation and supersedes a saved face-down view. A failed or interrupted
control batch discards queued preset framing while preserving valid camera
rotations, including rotations made while that batch was pending. Unknown native
fields alone do not invalidate the previous camera or release saved face-down
framing. Each successful preset becomes the recovery baseline for later commands;
rotations made after that preset was queued remain part of the view.
Hub-client also emits a view rotation for external cardinal observations, without
sending another device command. Local rotation readback reconciles the optimistic
view after its grace, so a different observed pose cannot leave the model behind.
[observed: `src/device-session.ts` `applyDeviceState`, `screenConfig`;
`src/client/simulator/screen-config-state.ts` `previewScreenConfig`;
`src/client/hooks/use-duo-framing.ts` `useDuoFraming`;
`packages/@expo/hub-client/src/useIosDevice.ts`]

The Hub's iOS client reads the same snapshot: when `observedDeviceState` is
present, it replaces the command fields for the fold that the Hub shows, so a
fold made with the Simulator's own controls shows there too. A config without
it keeps the command fields. The Hub's preview of a local command ends when the
command's config matches it. After a local Rotate, the client follows the
hinge again once the rotation lands. The helper keeps the last command's pose,
so with an observation, a Rotate lands when the observed physical orientation
reaches its target: the physical orientation that the Rotate starts from,
turned by its quarter turns, as serve-sim's rotation tracker
(`duo-rotation-state.ts`, serve-sim at ace59bf34, #385) counts them (Rotate
from Laptop lands upside down, observed on an iPhone Duo on 2026-11-03);
without one, when the command pose clears. A Rotate starts from the target of
a Rotate that has not landed, else from the orientation of a sent pose command
that the device does not show yet, because that command moves the device
first, else from the observed orientation. A pose command still queued behind
another hinge command goes out after the Rotate, so it does not count. Another
orientation change, such as the readback of a pose command sent before the
Rotate, does not end it. As in serve-sim's rotation tracker, a Rotate that the
device does not take ends after the 1500 ms readback grace. The observation
that ends a Rotate is the new pose baseline: a turned Laptop reads as Book, but
nobody selected Book, so `physical.pose` stays null and the turned view stays
until a later preset. The client compares the observed pose with the one it saw
while its last command was pending, so a readback that still lags that command
does not undo its physical pose [observed: `observedScreenConfig` and
`isRotationReadback` in `packages/@expo/hub-client/src/screen-config.ts`,
`turnedPhysicalOrientation` in `orientation.ts`, `turnDuo` and `landRotation`
in `useIosDevice.ts`].

Duo defaults to **3D**. The **Preview mode** selector in Simulator settings
switches between 2D and 3D and remembers the choice in the browser. The 3D view
loads Apple's `V68.usdz` from a local Xcode installation, with the live stream
on its cover or inner display. Folding, unfolding, and
switching poses animate continuously, including when a new preset interrupts a
transition. Closed presents the cover straight toward the viewer, and Open
presents the inner display straight toward the viewer. The view initializes from display geometry, then follows native physical
orientation for external rotations. UI rotation previews immediately and ignores
stale native readback for up to 1500 ms, so acknowledgement does not turn the
model twice. A pending hinge command retains that UI turn through the grace
timer; readback reconciles it after the hinge releases the view. [observed:
`useDuoFraming`, `createDuoRotationState`]
If no physical baseline existed when the UI rotated, its first
native sample establishes absolute camera framing; subsequent turns apply
immediately. That first sample may briefly correct an optimistic guess. Pose presets choose their own physical camera framing. In Closed, Book (Partially open), and Open, hinge edits
smoothly turn the cover or inner screens toward the viewer while retaining the
chosen portrait/landscape orientation. Display switches and delayed app orientation
updates never rotate the model; physical orientation updates do.
Laptop has a level base and horizontal hinge; Tent presents the outer cover
screen with both halves descending from a horizontal ridge. In these two tabletop
modes, slider adjustments preserve the view through the closed and open endpoints.
Laptop folds around its stationary base; Tent folds symmetrically beneath its ridge.
The browser's reduced-motion preference applies pose changes immediately.

Drag either outer-edge handle to fold or unfold the 3D preview. Near closed
(30° or less), only the original handle remains visible. Both handles also
support arrow keys, Home to close, and End to open.

Raw framebuffer pixels use a fixed mapping to each physical panel: no rotation
for the cover, and a clockwise 90° rotation in canvas coordinates for the inner
display. This matches the inner panel's native 270° mounting in Y-up coordinates.
App rotation is already present in the captured pixels, so the renderer does not
apply an additional correction from app orientation or the model's viewing angle.
Stream orientation updates affect the live display, independently of the saved
model view. Rotate controls turn that view immediately without waiting for a frame.
Native frames fill their corresponding panels without changing aspect ratio;
touch coordinates use the inverse of the same mapping. The inactive display
keeps its last decoded frame while the simulator switches between cover and inner
screens. As soon as a pose requests the other display, updates to the departing
panel stop so its shutdown frames cannot replace that cached image.

Like the 2D DeviceKit artwork, the model and textures stay in the host's Xcode
installation. No model, converted copy, or offline model-editing tools are
bundled in the repository. The server serves the original USDZ at
`grid/api/devicekit-model`; the browser loads its geometry and materials and
binds the live displays and hinge in memory. No request to Apple is needed.
The model is resolved relative to Xcode's `Contents` directory at:

```text
SharedFrameworks/DeviceKit.framework/Versions/A/PlugIns/CoreDevicePopDeviceKitExtension.devicekitplugin/Contents/Resources/V68.usdz
```

`DEVELOPER_DIR` or `xcode-select -p` takes priority. If that Xcode lacks the
asset, serve-sim checks installed apps in `/Applications` and `~/Applications`.
An absent/incompatible model or WebGL failure uses the 2D preview; selecting 3D
retries loading. AX inspection also uses the flat view to align its overlays.
Laptop and Tent still apply their native settings in 2D, while their folded
device shapes are shown only in 3D.

Each control waits for acknowledgement. While dragging, the latest queued
angle replaces intermediate values; selecting a preset replaces queued slider
changes. Disconnects, failures, and timeouts discard queued changes so they
are not replayed on reconnect or on another device.

Protocol clients can select the active physical surface without moving the
hinge by sending the acknowledged hinge command `{ control: "physical", value:
"faceup" | "facedown" }`. The screen config advertises
`supportsPhysicalOrientation` when this is available, and reports the confirmed
`physicalOrientation`. Face down is accepted only while the hinge is partially
open because it uses the simulator's Table Mode sensor to elect the outer
surface. The 3D preview follows it to the cover, as it does for Tent.

With the simulator focused, Option+Shift+1–5 (⌥⇧1–⌥⇧5) select Closed, Open,
Laptop, Book, and Tent. Command+1–5 remain available for browser tab switching.

The existing CLI uses degrees and keeps its three angle aliases:

| Alias     | CLI                      | Angle | UIKit status    |
| --------- | ------------------------ | ----- | --------------- |
| Fold      | `serve-sim hinge fold`   | 0°    | `closed`        |
| Half Fold | `serve-sim hinge half`   | 90°   | `partiallyOpen` |
| Unfold    | `serve-sim hinge unfold` | 180°  | `fullyOpen`     |

The CLI also accepts an angle, such as `serve-sim hinge 120 -d <udid>`. A command
waits for an acknowledgement and reports failures instead of assuming that
writing to the input socket changed the device.

Run `serve-sim hinge` without a position to read the observed angle, pose, and
physical orientation as JSON. `tableMode` is the acknowledged setting;
`tableModeActive` is the observed native sensor activity, which can differ from
that setting. The response also reports whether Table Mode is available. It
does not move the device. Unknown fields are left out; a failed native read
returns an error instead of a successful partial state. [observed:
`DeviceSession` command `0x13`, `NativeHid.hingeControlEligibility`]

## Hinge state at startup

Before serve-sim reports hinge support, it reads the native hinge angle, so the
angle is correct even if the device was folded before serve-sim started.
The command-state lookup reads the native angle and uses saved physical orientation
and Table Mode. During #139, an orientation probe crashed before returning;
recording now uses a separate native observation path described below
[observed: `src/device-session.ts` `hydrateHingeState` and `applyNativeHingeState`, #139].

serve-sim therefore saves the last confirmed pose, physical orientation, and
Table Mode for each device in its state folder (`hinge-<UDID>.json`). At startup
it restores them only when the saved angle matches the native angle. A different
angle means the hinge moved while serve-sim was stopped, so the saved fields
stay unknown. The limit is that a change made outside serve-sim at the same
angle cannot be detected; choose a pose again to update the saved state
[confirmed: Gabe Debes, 2026-09-24].

Manual angle changes and rotation clear the selected pose, including after a
restart.

A hinge command that arrives before the startup read first reads native state
and the saved record, so its save keeps the saved orientation. This includes a
pose command that fails. After a rotation, it keeps the orientation that the
rotation set: the target of a physical rotation, or unknown after a legacy one.

## Confirmed hinge state

Acknowledged control updates share one recorder for legacy command fields and timestamped readback overlays. Raw native snapshots remain separate. The native read returns raw tabletop activity alongside the reconciled control fields in one actor turn; `tableModeActive` never uses the acknowledgement overlay. `hingePose` follows reconciled controls so an acknowledged Tent remains readable before the next sample. Legacy helpers without the readback protocol retain config command fields. Readback omits Table Mode availability until angle and orientation are known; unknown does not mean unavailable.

Recording and live preview observe native pose separately from the successful-command cache and
saved startup state. It opens the hinge stream with requested 100 ms updates and
a one-degree threshold, plus a generic motion stream for physical orientation
and tabletop activity. Neither requested cadence nor injected update frequency
changes the saved timeline's four-per-second pose limit. Geometry boundaries
retain their first written frame. Ordinary iPhones skip the private motion path.

The first listener starts observation; the last cancels and awaits
teardown. Boot and connection identities reject callbacks from old producers;
independent native timestamp watermarks reject history and out-of-order angle,
motion and orientation-query samples. A failure clears observed fields and
retries after one second while a recording or live preview remains active. Consecutive
failures of one kind (error domain and code) double that delay up to 30 seconds. Each kind logs once;
an accepted update or a new observation resets the delay and the logged kinds, so an
ordinary iPhone that CoreDevice cannot find, or a stream that registers and then fails,
does not log every second. A stationary device's
Table activity can be unknown until a fresh motion event arrives.

When CoreDevice does not list the device, the observation logs a troubleshooting
hint once per observation task: check `xcrun devicectl list devices`, then consider
a stale per-user CoreDeviceService after an Xcode update. Restarting that service
is a manual step and can interrupt other device sessions; serve-sim does not do it
automatically [observed: `CoreDeviceBridge.runDeviceStateObservation`].

Apple's native tabletop value zero (`Ambiguous`) records `tableMode: false`;
recognized values 1–10 record `true`. Missing or unrecognized values are absent.
This reports observed activity, not whether the Table Mode control is enabled.
See [recording metadata](0001-serve-sim-video-pipeline.explainer.md#device-state-metadata)
for the format and video-clock contract. Live notifications keep one dispatch in
flight and one latest full snapshot pending, independently of video backpressure.

[observed: `Sources/SimNative/CoreDeviceBridge.swift`,
`Sources/SimNative/CoreDeviceHingeReadback.swift`,
`Sources/SimNative/CoreDeviceState.swift`, `Sources/SimNative/CoreDeviceStateReadback.swift`,
`Sources/SimNative/CaptureEngine.swift`, `Sources/SimNative/DeviceStateDelivery.swift`,
`Sources/SimNative/sim-module.swift`; `Tests/SimNativeTests/DeviceStateSubscriptionTests.swift`]

## Android emulators

serve-emu moves a foldable emulator's hinge with `POST /api/fold` and
`{ "hingeAngle": number }`. It accepts angles from 0 to 180, the range
serve-sim accepts for the iPhone Duo, and sets the emulator's `hinge-angle0`
sensor. Android derives the posture from the angle, using the AVD's
`hw.sensor.hinge_angles_posture_definitions`. On `pixel_fold`, 0–30° is closed,
30–150° half-opened, and 150–180° opened [observed: `pixel_fold` `config.ini`,
Android Emulator 37.2.12, API 37].

Not every hinge moves from 0° to 180°: the SDK's 8" Fold-out moves from 180°
to 360° [observed: `8in Foldable` in `devices.xml` from the SDK's `sdklib`].
Every fold status therefore reports `hingeRange`, read from
`hw.sensor.hinge.ranges` in the `hardware-qemu.ini` that the emulator writes at
launch, and serve-emu refuses an angle outside it. `hingeRange` is null when
serve-emu cannot read that file, for example when adb reaches an emulator on
another host. Angle writes fail when the range is unknown; posture writes remain available [observed: `readHingeRange` and `setHingeAngle` in
`packages/serve-emu/packages/serve-emu/src/fold.ts`].

The emulator console stores a new angle at once, but the guest receives it
about 100–200 ms later. Until then `device_state` still reports the previous
posture: 5 of 24 reads taken right after a change did so [observed: `pixel_fold`,
Android Emulator 37.2.12, API 37]. serve-emu therefore waits until
`dumpsys device_state` reports the new angle before it answers. Android
receives the angle in eighths of a degree, and can keep the previous eighth
after a change of a few hundredths: 90.123° arrives as 90.125°, and 33.33° set
after 33.3° stays at 33.25° [observed: `pixel_fold`, Android Emulator 37.2.12,
API 37, 2026-10-15]. The wait therefore accepts an angle within an eighth of a
degree, and serve-emu then confirms the exact angle with the console.

Before changing the console angle, serve-emu reads the guest sample. A matching
sample that is unchanged and differs from the requested angle is ambiguous:
it can be the old sample before delivery, or a legitimate rounded value. It
gets the existing two-second readback window to settle. A changed matching
sample or an exact match can finish early; an unchanged rounded match can finish
at the deadline, so sticky eighths still work. This adds a baseline guest read
when the console angle changes and can take two seconds for tiny changes that
stay within the same rounded sample. The returned posture is the latest guest
observation, not proof of a fresh sensor event; an older guest with no sensor
values cannot supply that confirmation [observed: `readAndroidHingeSample`,
`waitForAndroidHingeAngle`, `setHingeAngle` in
`packages/serve-emu/packages/serve-emu/src/fold.ts`].

## APIs inside an iOS app

The iOS 27.1 SDK provides `UIHinge`, `UIHinge.Status`, and `UIHingeInteraction`.
Attach an interaction to a view to receive the initial hinge state and later
updates. `update.hinge` can be nil when the view leaves a hierarchy that provides
hinge updates. `UIHinge.angle` is in **radians**; its status is `unknown`, `closed`,
`partiallyOpen`, or `fullyOpen`. The SDK recommends using status when only the
posture matters, because angle-update frequency and precision are system policy.

These are observation APIs for apps. They do not fold a physical device.

SwiftUI offers `onHingeChange`, whose closure receives the previous and current
hinge context. Apple calls this the **Hinge API**. Use hinge data for interactions
and effects; use scene geometry, arrangement, and region APIs for layout.

Source: `UIKit.framework/Headers/UIHinge.h` and `UIHingeInteraction.h` in the local
Xcode 27.1 beta iPhoneSimulator SDK, Apple's [UIHinge documentation](https://developer.apple.com/documentation/uikit/uihinge),
and [Leverage multiple displays and scenes on iPhone Duo](https://developer.apple.com/videos/play/tech-talks/111464/).

## Device Hub's hidden Action Bar

Xcode 27.1's Device Hub has an internal Action Bar for iPhone Duo. Enable it,
then quit and reopen Device Hub:

```sh
defaults write com.apple.dt.Devices com.apple.dt.coredevicepop.useInternalV68ActionBar -bool true
```

The bar exposes a continuous 0–180° hinge slider, five pose presets, rotation
controls, and Table Mode. The preset shortcuts and physical states are:

| Shortcut | Pose   | Angle | Physical orientation | Table Mode |
| -------- | ------ | ----- | -------------------- | ---------- |
| ⌘1       | Closed | 0°    | Portrait             | Off        |
| ⌘2       | Open   | 180°  | Portrait             | Off        |
| ⌘3       | Laptop | 90°   | Landscape left       | Off        |
| ⌘4       | Book   | 90°   | Portrait             | Off        |
| ⌘5       | Tent   | 80°   | Face down            | On         |

These orientations describe the physical device, independently of the active
panel's native rotation. A Laptop preset therefore differs from sending a 90°
hinge angle alone. Non-Tent presets release Table Mode before applying their
hinge angle and orientation. Tent sets 80°, then face down, then Table Mode.
serve-sim activates the outside display with Table Mode while holding a
landscape-left physical orientation, then waits for its orientation readback
before sending face down. This gives iOS time to rotate the cover instead of
retaining the previous portrait interface orientation. Apps that lock their
orientation still enter Tent after a bounded wait. The final physical state
remains face down.
Device Hub's hinge-slider editing callback releases Table Mode, and its
rotation control sends the new orientation before releasing Table Mode.

Table Mode is a persistent simulated state. Device Hub enables its control for
these combinations:

| Hinge state    | Physical orientations                                     |
| -------------- | --------------------------------------------------------- |
| Closed         | Landscape left or right                                   |
| Partially open | Portrait, upside down, landscape left or right, face down |
| Open flat      | Portrait                                                  |

The installed Action Bar exposes one hinge-angle slider. Its other physical
controls are presets and rotation controls; no independent pitch, roll, or yaw
sliders were found.

Device Hub changes the rotation control from Rotate Right to Rotate Left while
Option is held. serve-sim's decimal input provides fine angle adjustment directly.

A second hidden preference controls how Device Hub sends a requested angle:

```sh
defaults write com.apple.dt.Devices com.apple.dt.coredevicepop.disableHingeInterpolation -bool true
```

With this enabled, Device Hub sends the target angle in one event instead of
sweeping through intermediate angles. It does not change the 3D model or
sliders. This is a Device Hub setting; serve-sim sends the requested angle
directly and does not depend on either preference.

The pose values, Table Mode availability, and preference strings above come
from the installed Xcode 27.1 beta binary:

```text
/Applications/Xcode-27.1.0-Beta.app/Contents/SharedFrameworks/DeviceKit.framework/Versions/A/PlugIns/CoreDevicePopDeviceKitExtension.devicekitplugin/Contents/MacOS/CoreDevicePopDeviceKitExtension
```

The hidden `HingeStatePoster` wallpaper visualizes the hinge with a circular
progress indicator and state labels: 0.00 Closed, 0.50 Partial, and 1.00 Fully
Open. The installed iOS 27.1 runtime contains its extension at this path relative
to the `runtimeRoot` reported by
`xcrun simctl list runtimes --json`:

```text
System/Library/ExtensionKit/Extensions/HingeStatePoster.appex
```

Its bundle identifier is `com.apple.Posters.HingeStatePoster`. The extension
declares a Lock Screen poster with `PRSupportsGallery = false`.

## Device Hub's simulation transport

DeviceHub's internal names are `closed`, `partiallyOpen`, and `openFlat`.
Its hinge slider sends a private CoreDevice vendor-defined HID event:

- Capability: `HIDVendorDefined.send(usagePage:usage:version:data:)`.
- Usage page `0xff61`, usage `0x5b`, version `0`.
- Data: `IOCFSerialize(dictionary, 1)` of the following dictionary:

```text
provider = com.apple.Virtualization.VirtualMachines
source = hinge-slider-control
type = range
value = angle in degrees, clamped to 0...180
```

This is a private Xcode API, separate from the public UIKit APIs.

DeviceHub's orientation picker uses the same transport with
`source = orientation-picker-control`, `type = enum`, and a value of `portrait`,
`pud`, `landscape-left`, or `landscape-right`. Duo ignores the legacy GSEvent
rotation path. The picker describes physical pose, so serve-sim converts the
requested screen orientation using the active panel's profile `nativeRotation`
(0° outside, 270° inside). Native display readback remains authoritative when an
app restricts rotation.

Table Mode uses a different report: a
`CoreDeviceUtilities.CustomButtonReport` with packed usage `0x005bff61`, sent
through `UniversalHIDService` to `HIDServiceID.avpCustom`. Its `down` field is the
desired enabled state. It must be retained until the next explicit change,
rather than sent as a button press followed immediately by release.

## Selecting the stream's display

The hinge angle alone is not a reliable substitute for the active display ID.
Display changes can arrive after the sensor angle changes. Both framebuffers
remain allocated, so choosing the largest surface can stream an inactive panel.
Legacy `SimScreenProperties.backlight` was also observed to retain stale values
after a fold. CoreDevice's display information supplies the authoritative active
display and orientation; capture and touch routing must follow the same display.

A session recording follows that same active display. It uses a fixed canvas
large enough for both native panels, with even dimensions for H.264; the
smaller panel is letterboxed during fold/unfold. See
[Video pipeline and recording](0001-serve-sim-video-pipeline.explainer.md).

The 3D preview retains one model while the active stream changes between the
cover and inner displays. Pointer input is projected onto the visible active
display and mapped back to its streamed coordinates.

In the flat framed view used for AX inspection, the closed screen uses
DeviceKit's `phone15` frame; half-folded and fully open use the same `phone14`
inner-display frame. The frame and hardware buttons rotate around the stream.
When a hinge command switches panels, the departing panel keeps its last
geometry until native readback identifies the destination panel. The new panel
ID, dimensions, orientation, and glass corners are then published together.
Failed commands release this hold; a two-second limit lets native geometry
recover even if the expected display election never arrives.
The inner frame's button PDFs declare `/Rotate 270`; both asset dimensions and
PNG conversion must apply that page rotation.

## Touch transport

The Duo's legacy Indigo inner-screen target (`0x40000003`) is disconnected.
Sending input there can abort `backboardd` with “Unable to dispatch event through
disconnected service.” This was a serve-sim transport mismatch, not an inability
of the simulator to accept inner-screen input.

Foldable touch input now uses CoreDevice's `UniversalHIDServiceCapability` and
Apple's `UniversalHID.DigitizerReport` / `DigitizerContact` constructors. Reports
go to touchscreen service `0x100 + screenID`: `0x101` for the cover and `0x103`
for the inner display. Each contact retains its identity until lift. Taps,
drags, wheel-generated drags, and two-finger gestures share this path; the
selected service stays pinned through each gesture's final report. Input waits
for capture to identify a panel. Capability lookup retries transient startup
failures and never falls back to the disconnected legacy inner service.

Ordinary iOS devices with one integrated display also prefer CoreDevice touch
when its symbols, value layouts, and per-device capability are available.
Unsupported digitizers retain Indigo. CoreDevice key encoding is optional for
ordinary iOS: its absence is logged without disabling touch or falling touch
back to legacy input. Setup still opens the keyboard service, which also starts
guest HID delivery; the missing-key-encoder regression verifies actual UIKit
touch receipts. If the digitizer opens but the keyboard service itself cannot
be opened, setup fails and the session reports input as unavailable: CoreDevice
then owns guest input, so legacy sends would be acknowledged without reaching
UIKit [observed: `openCoreDeviceHID`, `HIDInjector.setup`, `NativeHid.setScreen`]
[confirmed: Gabe Debes, 2026-10-17]. If keys cannot be encoded, native
setup reports that capability separately: `NativeHid` logs and rejects keyboard requests, config publishes
`keyboardUnavailable`, and the preview shows a keyboard-only warning while
touch remains usable. Legacy keyboard sends also failed delivery under the
reproduced ownership state, so they are not a fallback for missing CoreDevice
encoding [observed: `SimHID.setScreen`, `NativeHid`, `DeviceSession.screenConfig`,
`StreamStatusPill`; local UIKit typing probe, 2026-10-16].

The shared setup gate deliberately also disables Home, rotation, and memory
warnings after a keyboard-service lookup failure, even where their backends
could operate independently. Keeping one setup gate is an accepted simplicity
tradeoff [confirmed: Gabe Debes, 2026-10-18]. Failure stays latched until the
session is recreated; capture can continue. This is distinct from the missing
key-encoder case, which disables only keyboard input [observed:
`HIDInputSetup`, `SimHID`, `NativeHid.setScreen`].

The local preview keeps streaming with the keyboard-only warning visible
[observed: iPhone 16e, iOS 27.0, injected missing key encoder, 2026-10-16]:

![Local preview with keyboard unavailable and touch still available](assets/0004/ordinary-ios-keyboard-unavailable.png)

Duo keeps its existing requirement for both transports
instead of falling back to its disconnected inner service.
Nonfoldable orientation stays on the legacy rotation path, and buttons continue
to use Indigo [observed: `HIDInjector.setup`, `openCoreDeviceHID`, `sendKey`, and
`sendOrientation`].

When capture omits its optional screen ID, ordinary iOS uses the sole integrated
panel ID from the static device profile; it does not guess ID 1 or select a
virtual output. Foldables still wait for capture to identify their active panel
[observed: `SimulatorDisplayProfile.singleIntegratedScreenID`,
`HIDInjector.setScreen`; `native-no-screen` case in `hid-ownership.e2e.test.ts`].

This also avoids an ordinary iPhone's silent legacy input drop when CoreDevice
HID owns guest input. On iOS 27.0, setting/posting
`com.apple.coredevice.dtuhidd.active=1`, restarting BackBoard, and reasserting the
active owner reproduces missing UIKit touches despite a successful legacy send
and WebSocket acknowledgement. Clearing the live flag alone is not a reliable
repair. Transport selection therefore uses capabilities rather than this
notification. Serve-sim never restarts BackBoard to repair input; only the
explicitly opted-in, dedicated-device regression does so [observed:
`src/__tests__/hid-ownership.e2e.test.ts`; local published 0.9.0 middleware
reproduction, 2026-10-16].

A failed CoreDevice capability lookup does not keep an ordinary iPhone on legacy
input for the rest of the boot. Legacy touches can be dropped once CoreDevice
owns guest input (see the reproduction above), so a lookup that fails at startup
and succeeds later must still move input to CoreDevice. On a production iOS 27
worker Simulator, preview taps stopped after the first Appium session and came
back only after a capture reboot; Appium taps and the Home button still worked
[observed: production session, 2026-12-10]. The worker logs did not record the
transport, so the cause of that case is not known. This change covers one
possible cause: a lookup that fails at startup.

After a capability lookup failure (code 8) on a setup that otherwise succeeds,
the injector looks the services up again in the background. It waits 1, 2, 4,
8, and 15 seconds, then 30 seconds between lookups. No lookup starts more than
10 minutes after the first fallback, so a runtime that never provides the
capability is not polled for the whole session. The 10 minutes include the
lookups themselves: one lookup can take about 50 seconds when it waits for
CoreDevice readiness on each of its tries. A missing CoreDevice shim (codes 6
and 7) stops the retry. A missing capability symbol is a lookup failure and is
retried; the e2e fixture hides one this way. The session disposes the HID when
it suspends for a reboot or closes. That stops the retry, also when setup is
still waiting for CoreDevice at that time. A lookup call already in progress
finishes, but no further service opens after dispose [observed: `HIDInjector.setup`,
`retryCoreDeviceHID`, `CoreDeviceHIDRetry`, `CoreDeviceHIDServices.open`,
`CoreDeviceBridge.capability`, `DeviceSession.suspendForReboot`].

A keyboard service that cannot be opened (code 9) during the retry is handled
differently from the same failure at setup. Setup reports input as unavailable,
because CoreDevice then owns guest input (see above). The retry keeps legacy
input and tries again, so it can still move input to CoreDevice when the
keyboard service opens later. Until then, legacy touches can be dropped without
an error, as they could before the retry existed. Whether a digitizer lookup
alone moves guest input to CoreDevice is not known [observed:
`retryCoreDeviceHID`; not tested].

When the services open, input moves to CoreDevice at once if no touch,
two-finger gesture, scroll drag, legacy key press, or legacy contact is in
progress. Otherwise the move waits for the next touch begin, Home swipe, scroll
drag, or key press that starts with nothing in progress, so each one ends on the
transport it started on. A legacy contact counts while it is down even when its
gesture target has ended, because viewers share one single-finger target. The
move can change keyboard availability, because CoreDevice key encoding is
optional. Touch and key calls therefore return keyboard availability from the
same actor turn as the send, `NativeHid` updates `keyboardUnavailable`, and the
session broadcasts the new config. A checked key fails when its call reports
keyboard input unavailable, and a key down whose call reports this rejects, so
the session does not record it as held. A key whose send fails while keys are
reported available still resolves, as before this change. A move while input is idle, or at a
scroll drag or Home swipe, is reported only with the next touch, or with the
next key when keys were available before the move. So
the first key after such a move can be dropped before the preview shows the
keyboard warning. When keys were unavailable before the move, `NativeHid`
rejects keys without calling native code, so keys stay rejected until the next
touch reports the change. Setup writes the chosen transport to stderr
without `SERVE_SIM_DEBUG_HID`, so `--quiet` stdout stays JSON [observed:
`adoptPendingCoreDeviceHID`, `CoreDeviceHIDHandoff`, `SimHID.touch`,
`SimHID.key`, `NativeHid`, `DeviceSession.createHid`;
`preview-late-coredevice` case in `hid-ownership.e2e.test.ts`, iPhone 17,
iOS 27.0, 2026-12-10].

CoreDevice capabilities belong to a boot. Every new main capture resets its
device's boot-bound cache, including ordinary devices; fixed-panel feeds share
the main session and do not reset it [observed:
`FrameCapture.start`; preview reboot case in `hid-ownership.e2e.test.ts`].

For independent checks on Xcode 27.1 beta:

```sh
xcrun devicectl device info displays --device <udid>
xcrun devicectl device motion hinge-angle --device <udid>
```

The motion command is a monitor. Its stdout can contain valid angle samples even
when a command timeout causes the final JSON report to record a timeout.

## 3D preview in the Hub

The Hub shows the iPhone Duo as serve-sim's 3D preview does, with Expo's own
model instead of Xcode's, and it also shows the iPhone 18 Pro, the Pixel 9 Pro,
and the Pixel 9 Pro Fold in 3D (see [Device models](#device-models)).
serve-sim's own preview keeps Xcode's model. The main `@expo/hub-client`
entry supplies only the device controls and streams, and the 3D renderer is a
consumer of them [confirmed] (Krystof Woldrich, 2026-10-21). The renderer is
the `@expo/hub-client/models` entry, moved there from
`@expo/hub-components/foldable` so that the expo.dev website can use it
[confirmed] (Krystof Woldrich, 2026-11-17). three.js is an optional peer
dependency of hub-client, and a consumer that does not import the `models`
entry does not load it [observed: `exports` and `peerDependenciesMeta` in
`packages/@expo/hub-client/package.json`].
[LLP 0019](0019-hub-client-device-models.spec.md) specifies the entry.

The contract [observed: `DeviceFold`, `DeviceDisplay`, and `DeviceClient` in
`packages/@expo/hub-client/src/types.ts`]. [LLP 0016](0016-hub-client-foldable-devices.spec.md)
specifies its platform-neutral parts and how serve-sim and serve-emu map onto them:

- `DeviceClient.fold` holds fold state and controls only: angle, pose,
  pending, error, `setControl`, `observe`, and the optional `tableMode` and
  `physical` groups. `capabilities.fold` lists the commands that the device
  accepts. `observe` reports each command's request, its submission with the
  display it elects, its acknowledgement, its confirmation, a failure, a new
  helper session that drops pending commands, and each rotation. A backend
  without a command lifecycle leaves `observe` out, and the
  contract requires no display or model fields, so a backend can offer fold
  controls without the 3D preview.
- `DeviceClient.displays` lists the `cover` and the `inner` display, each
  with `active` and an `attachVideo` ref callback. The client owns each
  display's transport as it does for the flat stream: the codec ladder, the
  transport lock, the session token, the helper session, statistics, and stream
  health. While any
  display has an element, the flat stream is parked; detaching every display
  resumes it. A consumer that attaches no display keeps the flat stream.
- `TouchSample`, `MultiTouchSample`, and `ScrollSample` take an optional
  `display`. Their coordinates are that display's, as `DeviceScreen` sends
  them, and they use the flat stream's mapping, input ownership, and
  cancellation. The helper routes input to the display that native readback
  reports, so a gesture that begins on another display is dropped through its
  end.
- `DeviceClient.deviceModelUrl` is the `grid/api/devicekit-model` route with
  the connection's base path, proxy mapping, and session token, which only the
  client knows. The Hub no longer reads it: the model comes from the device's
  identity and the package's model files [observed: `deviceModelPreview` in
  `packages/@expo/hub-client/src/models/device-models.ts`].

The 3D component keeps the presentation state that serve-sim's client keeps
beside its hinge state: the model's framing, the framing restored after a
failed preset, face-down framing, panel handoff counts, cache on fold, size,
and the hinge handles. It follows the client's fold events, so a preset frames
the model the same way whether it comes from Fold settings or from a keyboard
shortcut on the model. It takes each preset's hinge angle from
`capabilities.fold.poses` and keeps serve-sim's display IDs (1 and 3) for its
own geometry only [observed: `useDuoFraming.ts`, `duo-displays.ts`, and
`DeviceModelScreen.tsx` in `packages/@expo/hub-client/src/models`].
A physical pose that another client or the Simulator selects frames the model as
a local preset does. The client reports it only after a local Rotate has landed. The framing reads the
client's fold state, so it follows the native observation [observed:
`useDuoFraming.ts`].

### Device models

Expo authored the models in expo/expo-simulators-3d-models, and hub-client
ships them as GLB files, which the Hub bundles with its dashboard. Krystof Woldrich asked for them to replace
Xcode's model and to cover the iPhone 18 Pro, the Pixel 9 Pro, and the Pixel 9
Pro Fold [confirmed] (Krystof Woldrich, 2026-11-03, in the agent brief). The
files, their source commit, and their sizes are in
`packages/@expo/hub-client/models/README.md`.

- **Description.** A model description names the GLB nodes that show each
  display, each display's framebuffer size and mount on its glass, the texture
  size, and for a foldable the two leaves and the bend [observed: `DEVICE_MODELS`
  in `device-models.ts`]. The scene keeps serve-sim's panel IDs: 3 for a phone's
  display or a foldable's inner display, 1 for a cover. The descriptions do not
  import three.js, so the frame reads them without loading the scene.
- **Selection.** The Hub server sets each device's `deviceModel` from the
  simulator's device type identifier or the emulator's hardware profile (a
  physical device's product model), next to the `model` that picks the
  screen shape (LLP 0017). An emulator
  without profile metadata gets no model, because its AVD name is the user's
  and can name another device. A device without a model keeps the flat
  preview, and only a device with a model shows the 2D/3D
  choice [observed: `appleDevice3DModel` and `androidDevice3DModel` in
  `packages/expo-device-hub/src/server/device-support.ts`, `modelAvailable` in
  `Dashboard.tsx`]. The consumer passes each model's URL as `deviceModelAssets`;
  the Hub imports the GLBs from `@expo/hub-client/models` as Metro assets, so
  `expo export` copies them into `dist/client`, and the standalone CLI serves
  them from there [observed: `DEVICE_MODEL_ASSETS` in `Dashboard.tsx`,
  `metro.config.js`]. Another consumer looks the model up by the device's
  hardware name (LLP 0019 [Model names](0019-hub-client-device-models.spec.md#model-names)).
- **Hinge.** The GLBs are in meters, and the scene scales them to the
  centimeters of Xcode's model, which its camera and framing assume. A
  foldable's left leaf, which holds the cover, turns with the scene's left fold;
  the GLB's hinge animation, whose time is the hinge angle, places the right
  leaf; and the flexible meshes bend by calculation, ported from the models
  repository. The body is centered on the middle of its two leaves, as Xcode's
  model was [observed: `rigDeviceModel` in `device-model-rig.ts`,
  `device-model-bend.ts`].
- **Bend.** The scene maps the stream once, flat over the open display, and the
  bend then moves the display's points. So a bend must keep the spacing of
  those points, or the stream stretches. The first port, of the models
  repository at `644e92e4`, put the points on the right curve but not evenly:
  at 96°, a step in the middle of the Duo's hinge became 1.43 times as long,
  and a step 2.9 mm to each side 0.72 times, so letters near the hinge grew wide
  or disappeared [observed: a row of the Duo's inner display, measured
  2026-11-04]. Krystof Woldrich saw it in the Hub and updated the models
  repository [confirmed] (Krystof Woldrich, 2026-11-04). The scene now ports
  that repository's tighter-fold runtimes at `319fd4bf`, in which flat X is arc
  length along the bend. The GLB files did not change. A step keeps its length
  within 0.5% on the Duo and 2% on the Pixel 9 Pro Fold, whose least spacing is
  near closed [observed: `device-model-bend.ts` and its tests].
  The bend runs on every change of the rendered angle, about 8.5 ms for the
  Duo and 2.6 ms for the Pixel 9 Pro Fold, so the rendered fold settles on its
  target once the rest of its spring is invisible, after about 70 frames
  instead of 170. A bend that throws falls back to the flat view, as a
  rendering error does [observed: `stepDuoFold` in `duo-pose.ts`, the render
  loop in `duo-scene.ts`; times measured with Bun in a review of this change].
- **Depth.** A display lies 2 to 4 micrometers in front of its glass and body.
  The camera's near and far planes (8 and 64 cm) keep the depth buffer fine
  enough to separate them; with the old 0.1 cm near plane, the closed Duo's cover
  showed bands of the glass behind it [observed: the camera in `duo-scene.ts`;
  the bands seen in the Hub on 2026-11-03].
- **Lighting.** Krystof Woldrich asked for less reflection when a device faces
  the camera [confirmed] (Krystof Woldrich, 2026-11-03, feedback on #559). The
  glare came from the scene's environment, three.js's RoomEnvironment, whose
  brightest wall panel lay behind the camera, where a face toward the camera
  mirrors it. The iPhone 18 Pro's Dynamic Island and top bezel showed almost
  white. Without that panel, the glare was gone; without the directional
  lights, the hemisphere light, or the clearcoat, or at a lower exposure, it
  stayed [observed: renders of the four models with one part changed at a
  time, 2026-11-03]. So the scene turns the environment half a turn about the
  vertical axis, and the panel lies behind the model. No model needs its own
  material change. The displays use an unlit material, so no light or
  reflection changes the stream [observed: `createSurface` and the environment
  in `duo-scene.ts`]. Krystof Woldrich then found the black bezels too gray
  beside the stream [confirmed] (Krystof Woldrich, 2026-11-12). The bezel
  materials are black in the models, with a base color of about 0.002; the
  gray was the room that their glossy glass mirrors. In a front render, the
  bezels of the Pixel 9 Pro Fold, the iPhone 18 Pro, and the Pixel 9 Pro had a
  median of 32 to 37 of 255, 1 to 4 without the environment, and 26 to 31
  without the lights, while the stream's black stayed 0 [observed: renders
  with one part changed at a time, 2026-11-12]. So each model description
  names its bezel materials, and the scene gives them a quarter of the room's
  reflection, which puts them at about 10; Krystof Woldrich chose a quarter
  over a tenth [confirmed] (Krystof Woldrich, 2026-11-12). The materials get
  their own environment map, turned as the scene's is: three.js r186 ignored
  their `envMapIntensity` with only `scene.environment`, and an unturned map
  brought the glare back [observed: the same renders; `bezelMaterials` in
  `device-models.ts`, `BEZEL_REFLECTION` in `duo-scene.ts`]. The iPhone Duo
  has no glass bezel: its inner display's border is a matte rubber seal, and
  its cover display's rim is matte anodized metal, and the direct lights
  brighten both as much as the room does. Krystof Woldrich asked for its
  borders to be as black as the iPhone 18 Pro's [confirmed] (Krystof Woldrich,
  2026-11-17). Both rendered at a median of 56, and a quarter of the room's
  reflection left them at about 40. A standard material has no control of its
  reflectance other than its metalness: at 0 it reflects 4% of the lights and
  the room, and toward 1 its own near-black color. So the rig sets the
  metalness of a model's matte border materials to 0.85, which puts the seal at
  10 and the rim at 12, beside 10 for the iPhone 18 Pro's bezel [observed:
  front renders of the open and the closed Duo with one value changed at a
  time, 2026-11-17; `matteBorderMaterials` in `device-models.ts`,
  `MATTE_BORDER_METALNESS` in `device-model-rig.ts`]. The GLB uses the same
  two materials for recesses: gaskets, camera barrels, the speaker and
  microphone cavities, and the inside of the USB-C port. They turn from gray
  to black as well, which suits a recess, and the USB-C contacts stay visible
  [observed: close renders of those parts at metalness 0 and 0.85,
  2026-11-17].
- **Streams.** The iPhone Duo streams each display on its own, and keeps its
  fold events, presets, and hinge handles. Every other model shows the flat
  stream. The frame's shape names the display it shows. The Pixel 9 Pro Fold
  folds to the angle of hub-client's Android fold (LLP 0016), and its hinge
  handles move the emulator's hinge; without a fold it shows its cover at 0° or
  its inner display at 180° [observed: `streamedPanel` in `duo-displays.ts`,
  `DeviceModelScreen.tsx`]. The scene draws an `<img>` source again on every
  frame. It skips a video frame that it already drew, and an Android canvas
  whose frame number from hub-client did not change; a canvas without a number
  is drawn on every frame. An MJPEG `<img>` keeps its `src` while its frames
  change (LLP 0015), so serve-sim's check for a new `src` showed only the first
  frame: the iPhone 18 Pro's 3D view did not change after a tap or Home
  [observed: `uploadScreen` in `duo-scene.ts`, `canvasFrameNumber` in hub-client;
  seen in the Hub on 2026-11-04].
- **Orientation.** A model without fold events turns with
  `client.orientation`, or the screen's orientation before the client reports
  one, so a turned device lies on its side. Its glass keeps the hardware's
  orientation: an upright frame of a turned device, which serve-emu sends, is
  turned back onto the glass, and a raw frame, which the flat view would rotate,
  is painted as it is. Input maps back the same way [observed:
  `modelFrameRotation` in `duo-pose.ts`, `deviceModelView` in `duo-view.ts`].
  Once serve-sim observes an iPhone's physical pose (`screen.deviceOrientation`,
  LLP 0013), iOS names `client.orientation` physically, and hub-client's
  `streamGeometry` frames the flat stream by that pose, also while the interface
  stays portrait. The model then rolls, and turns the frame onto the glass, by
  the interface orientation that the pose shows, the opposite landscape as in
  UIKit, so both views frame the screen alike [observed:
  `modelFramingOrientation` and `modelRollOrientation` in `duo-pose.ts`,
  `streamGeometry` in hub-client `orientation.ts`].
- **GPU time.** Krystof Woldrich saw the iPhone 18 Pro's 3D view drop frames
  where its 2D view stayed smooth [confirmed] (Krystof Woldrich, 2026-11-17).
  The main thread was not the cause: each animation frame took about 4 ms of
  script. The GPU was: three.js draws the whole scene a second time for any
  transmissive material, into a 4x multisampled target of the canvas's size
  with mipmaps, and every model authors its camera glass as transmissive. In
  T3 Code's browser (Electron, Apple M4 Pro, a 2560 x 1600 canvas), a 3D frame
  took a median of 57 ms of GPU time, and 359 of 360 frames took more than
  16.7 ms; without transmission it took 2.6 ms, and 4 of 360 did. A transmission
  target at a quarter of the resolution still took 7.8 ms [observed: WebGL timer
  queries in the Hub and in a render page, 2026-11-17]. So the rig draws that
  glass as plain transparency, at a tenth of its near-white color, which keeps
  the lenses and the flash as the authored glass shows them [observed:
  `CLEAR_GLASS_OPACITY` in `device-model-rig.ts`; renders of the iPhone 18
  Pro's back, 2026-11-17].
- **Hit tests.** After that change, he still saw the 3D view stutter while he
  used it, where the 2D view stayed smooth [confirmed] (Krystof Woldrich,
  2026-11-17). A pointer is tested against the whole device, so that the
  chassis hides a display behind it, and every pointer move ran that test
  over every triangle: 162,000 for the Pixel 9 Pro and 679,000 for the iPhone
  Duo, 6 to 30 ms per test. With a dragging pointer on the iPhone 18 Pro, a
  pointer move took a median of 10.1 ms, and 172 of 480 frames came more than
  25 ms after the one before; the 2D view had none [observed: timings of the
  rigs in Bun, and of the Hub in headless Chrome at 1338 x 1570 with a stream
  that changes on every frame, 2026-11-17]. The loader now builds a triangle
  index (a bounding volume hierarchy, from three-mesh-bvh) for every mesh, in
  slices of 8 ms so the page stays responsive; that takes 50 to 330 ms. A test
  then takes about 0.1 ms, 0.8 ms for the iPhone Duo, and gives the same
  nearest hit. A pointer that only hovers is tested once per frame, by the
  loop, and not in its event. A bend moves the flexible meshes, so their index
  is refit: 4 ms per frame once the fold rests, and at once for a press or a
  drag; while the fold moves, a hovering pointer keeps its cursor. The same
  drag then took a median of 0.3 ms per pointer move, with 1 late frame of 480
  [observed: `indexDeviceModel` and `refitBounds` in `device-model-rig.ts`,
  `intersectDevice` and the loop in `duo-scene.ts`; the same measurements,
  2026-11-17]. What remains is MJPEG: the scene draws the stream's `<img>`
  into its texture, and the browser decodes each new frame for that on the
  main thread, about 7.5 ms for a full-size iPhone 18 Pro frame with dense
  content, while the 2D view's decode runs off it. `createImageBitmap` of the
  `<img>` also decodes on the main thread, so a decode off it needs the
  frame's bytes from hub-client [observed: the texture upload's time in the
  same runs; `createImageBitmap` blocked for 40 ms].
- **Keyboard focus.** A press on the model takes the keyboard focus, as on the
  flat screen, unless `preserveKeyboardFocus` is set: the Hub sets it while a
  mobile browser's keyboard is open, so its capture input keeps the focus
  [observed: `DeviceModelScreen.tsx`, `PhoneFrame.tsx`, `StreamPanel.tsx`].

### Stage size

In the Hub, the 3D stage is as large as the flat (2D) device can be, the longest
of its displays for a foldable (the Duo's cover), so that
in a large window the Duo has about the same size in 2D and 3D, and every
device fills the stream area by the same rule: a 480 px cap on the device's short side
[confirmed] (Krystof Woldrich, 2026-10-30, after a review found that the
unbounded stage made the Duo more than twice as large in 3D as in 2D on a
2560 x 1440 window). The flat Duo cover is 480 px wide at that cap, so its long
side is 698 px (DeviceKit's 1398 x 2034 framebuffer). The stage caps both of
its sides at that long side plus the 32 px fill inset on each side (762 px),
so that any pose or rotation fits. At the cap, the model in "Fill available
space" keeps the 32 px inset, so its limiting side is about the cover's 698 px.
Below the cap, the stage shrinks to the
stream area: the space that `StreamPanel` keeps clear of the device title
above and the controls below, including the fold error line [observed:
`modelStageStyle` in `PhoneFrame.tsx`, `modelStageMaxSide` in `duo-stage.ts`].
There the model keeps the fill inset on its limiting side, so below the cap it
is 64 px smaller than the flat Duo, which fills the stream area. serve-sim keeps its fixed 580 px 1:1 stage [observed:
`DUO_STAGE_DEFAULT_WIDTH` in `src/client/client.tsx`]. This difference is
intended.

- Only the container sizes the stage. A native screen configuration never
  does, so folding, rotating, and changing displays do not resize it; a resize
  then would animate on top of the hinge motion. A window or sidebar resize
  does resize it. While a fold error shows, the stage is shorter by the height
  of the error line, which can wrap [observed: `modelStageStyle` in
  `PhoneFrame.tsx`, the measured controls block in `StreamPanel.tsx`].
- The stage can be wider or taller than it is high. The base view spans the
  largest centered square of the stage; on a square stage this is serve-sim's
  zoom. "Keep same size" shows the model at the size of that square, so at
  rest no pose crosses the edges of a narrow stage. While the device folds or
  rotates, its model can cross the edge for a few frames, as in serve-sim:
  the limit below applies only to "Fill available space". That mode fits the
  current pose in the whole stage with a 32 px inset on the limiting side
  [observed: `duoStageZoom` and `duoFitScaleFromExtents` in `duo-layout.ts`].
- In "Fill available space", a new pose springs the fill factor, so the model
  eases into its framing. The fill target follows the folded geometry on every
  frame, and opening a pose widens the model faster than the spring shrinks
  the factor. So the sprung factor never exceeds the fit with a 16 px inset,
  which is how far the hinge handles sit outside the model; the model never
  crosses the stage edge, and the handles stay clear of the title and the
  controls. While the limit holds, the zoom can change faster from frame to
  frame than the spring alone would, but the model's limiting edge stays 16 px
  from the stage edge, so it does not jump. The fill inset must be at least the
  handle offset, or the limit would hold on every frame [observed:
  `DUO_FILL_INSET` and `DUO_HANDLE_OFFSET` in `duo-stage.ts`]. serve-sim springs without this
  limit [observed: `stepDuoSpring` for `fitScale` in serve-sim's
  `src/client/simulator/duo-scene.ts`].
- A stage or window resize sets the fill factor at once. The base zoom follows
  a resize at once, so the model keeps its fill through the resize instead of
  easing back to it; the limit above already keeps it inside the stage. This
  happens when a sidebar opens or is dragged and the stage's short side is its
  height. So that the zoom follows the stage in the same frame, the render loop reads the stage's layout size before each frame: a
  sidebar's width transition has already moved the stage, and a
  `ResizeObserver` reports that only after the frame is drawn [observed:
  `stepDuoZoom` and `stepDuoFit` in `duo-layout.ts`, the render loop in
  `duo-scene.ts`].
- Pointer raycasting and the hinge handles use the rectangles of the canvas and
  the stage, so they need no square [observed: `castRay` and `projectedHandle`
  in `duo-scene.ts`]. The agent overlay covers the whole stage, as it covered
  the square one [observed: `PhoneFrame.tsx`].

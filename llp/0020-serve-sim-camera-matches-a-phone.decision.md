# LLP 0020: The simulated camera behaves like a phone's camera

**Type:** Decision
**Status:** Draft
**Systems:** ServeSim
**Author:** Claude (agent), direction by Eric Dauenhauer
**Date:** 2026-12-01
**Related:** [LLP 0007](0007-serve-sim-capability-loader.explainer.md), [LLP 0011](0011-serve-sim-session-startup.explainer.md)

> File paths are relative to `packages/serve-sim/packages/serve-sim`. The injector's lifecycle details are in
> [LLP 0007.000](0007.000-serve-sim-camera-lifecycle.explainer.md).

## Context

The injector used to treat the simulated camera like an external camera that is plugged in and out. Before
the first Enable, apps saw no camera. Disable removed the camera: the injector posted
`AVCaptureDeviceWasDisconnectedNotification`, and new camera queries returned no device.

iPhone apps look for the camera once, when the camera view mounts. expo-camera 58 does this
[observed: `CameraSessionManager.swift` in CoinFlip's `node_modules/expo-camera`]. When the view mounts
with no camera, `startSession()` returns early and never creates its `AVCapturePhotoOutput`. The view
still sends `onCameraReady`. After the camera appears, `takePicture` uses the real capture path, finds no
photo output, and throws "Camera is not ready yet. Wait for 'onCameraReady' callback". expo-camera ignores
`AVCaptureDeviceWasConnectedNotification`, so only a remount or an app restart recovers
[observed: simulator log of CoinFlip, 2026-12-01: an empty `AVCaptureSession` at 15:02:50, the injector
loaded at 15:02:54, a working session only after the view mounted again at 15:04:32].

The injector cannot repair that session. The session has no input or output to change, and the missing
output is a nil property inside the app's own object.

## Options

1. Repair existing sessions when the injector connects. This does not fix expo-camera, as described above.
2. Tell users to restart the app or reopen the camera screen. Eric Dauenhauer rejected this.
3. Make the camera behave like a phone's camera: present from launch, with the feed coming and going.

## Decision

Option 3 [confirmed: Eric Dauenhauer, 2026-12-01: "match native (i.e. real, physical phone) behavior as
closely as possible"; no "no camera" option for now].

On a phone, the built-in cameras are always present and never send device disconnect notifications. A
camera that an app cannot use, for example because another client holds it, is reported as an interrupted
capture session with a reason, and the session resumes when the camera is free again [inferred: iOS
AVFoundation behavior, not observed in this repository].

### The cameras are always present

Once loaded, the injector reports the fake cameras in every query, input creation, discovery session and
image picker check, whatever the feed state. `isConnected` is always YES [observed:
`Sources/SimCameraInjector/SimCamSwizzles.m`, `SimCamFakes.m`].

When the injector loads into an app that is already running, it posts
`AVCaptureDeviceWasConnectedNotification` once, so an app that listens for new cameras can still find
them. This covers an app that started before the camera was enabled.

### Feed loss is an interruption

The feed is attached while a live helper publishes the shared memory with its active flag set. When the
feed goes away (Disable or a helper that exits), each running fake session
posts `AVCaptureSessionWasInterruptedNotification` with reason
`AVCaptureSessionInterruptionReasonVideoDeviceInUseByAnotherClient`, and `isInterrupted` becomes YES.
Preview layers clear their contents. When the feed returns, the session posts
`AVCaptureSessionInterruptionEndedNotification` and frames resume in the same session. A session that
starts with no feed is interrupted right after `AVCaptureSessionDidStartRunningNotification`. A stopped
session ends its interruption without a notification.

A photo taken with no feed fails with `AVErrorSessionWasInterrupted` (-11818).

## Consequences

- An app that opened its camera after the injector loaded follows every later source change, Disable and
  Enable, without a remount.
- Disable still removes the capability record, so apps launched afterwards see no camera, and apps see no
  camera before the injector loads. Arming the camera at session start is a separate change.
- Apps that started before the camera was enabled have no injector. Only a restart reaches them unless they
  handle `AVCaptureDeviceWasConnectedNotification` (LLP 0007, "Arriving late").

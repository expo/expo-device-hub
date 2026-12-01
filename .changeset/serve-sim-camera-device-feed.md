---
"@expo/serve-sim": minor
---

The simulated camera is a device-wide feed that behaves like a phone's camera. A serve-sim session arms it with the placeholder feed before apps start, so apps that the session starts see a back and a front camera from launch. `serve-sim camera enable` sets the feed for every app, including apps opened outside serve-sim, without restarting apps or changing camera permissions. `serve-sim camera disable` stops the feed: once loaded, the cameras stay present, and running capture sessions are interrupted (`AVCaptureSessionWasInterruptedNotification`, reason `VideoDeviceInUseByAnotherClient`) until the next enable. Without a serve-sim session, disable also removes the camera record, so apps launched later get no camera. Photos from the fake camera now reach the app's `AVCapturePhotoCaptureDelegate`, and a capture with no feed fails with `AVErrorSessionWasInterrupted`. Disabling the last capability with no serve-sim session running removes the capability loader.

Camera discovery honors requested device types. Requests that exclude wide-angle cameras receive only native matches and may return no devices.

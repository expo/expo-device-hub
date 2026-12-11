---
"@expo/hub-client": minor
---

Add the live camera feed for Android emulators to `DeviceClient`. `startBrowserCamera` feeds this browser's camera to both emulator cameras, `stopBrowserCamera` stops it, and `setCameraSource` shows the placeholder, the stored image or video, or a host webcam. `camera` now reports `mode`, `liveSupported`, `emulatorRestartRequired`, `source`, `inUse`, and the other live fields, with fallback values for an older serve-emu. A backend without the camera socket keeps the still-image path. Callers constructing `DeviceCameraStatus` or `DeviceClient` objects directly must provide the new required fields on both interfaces.

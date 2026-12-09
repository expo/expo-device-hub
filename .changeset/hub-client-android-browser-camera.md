---
"@expo/hub-client": minor
---

Report the live status of the Android emulator camera. `DeviceCameraStatus` has 9 new required fields: `mode`, `liveSupported`, `emulatorRestartRequired`, `source`, `webcamId`, `streaming`, `inUse`, `activeCameras`, and `physicalRotation`. When an older serve-emu sends no live fields, the client uses fallback values: `mode` is `"imagefile"` when the camera was wired at launch (else `null`), `source` is `"image"` when a feed has a custom image (else `"placeholder"`), `liveSupported`, `emulatorRestartRequired`, and `streaming` are `false`, `activeCameras` is empty, and `webcamId`, `inUse`, and `physicalRotation` are `null`. The client marks such a response as from an older server by the missing `mode` field, so it can ask the user to update serve-emu instead of the emulator.

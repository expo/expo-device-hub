---
"@expo/hub-client": minor
---

Add microphone controls for Android emulators to `DeviceClient`. A client can play an audio file into the emulator's microphone, loop it, replay it, and clear it. A client can also stream the browser's microphone with `startBrowserMicrophone` and `stopBrowserMicrophone`. Check `capabilities.microphone` before you show the controls.

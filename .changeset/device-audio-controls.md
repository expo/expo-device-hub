---
"@expo/hub-client": minor
"expo-device-hub": minor
---

Device audio on iOS and Android WebRTC previews. `useDeviceAudio` plays the device audio track: it always starts muted, unmutes only from a click, remembers the volume (not the unmute) for the browser, and tries to resume by itself after an interruption. `AudioControls` shows a mute button, a volume slider, and a "device is playing sound" sign while muted. `DeviceScreen` and `DeviceModelScreen` show the controls by default; pass `showAudioControls={false}` when an enclosing frame plays the audio. The Device Hub dashboard shows the controls under the device frame.

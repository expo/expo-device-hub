---
"@expo/hub-client": minor
"expo-device-hub": patch
---

Device audio plays in stereo: the WebRTC offer asks for stereo Opus, and playback keeps both channels. A restart that the viewer did not ask for (an ICE retry, a codec restart) keeps the viewer's unmute: the new audio track plays unmuted, and shows muted if the browser refuses. A new preview still starts muted. The new `previewKey` option of `useDeviceAudio` names the preview, for example the device id: another key starts muted. The Device Hub dashboard passes the device id.

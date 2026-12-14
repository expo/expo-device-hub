---
"@expo/hub-client": minor
---

WebRTC previews offer a receive-only audio track after the video track. `DeviceClient.audioTrack` reports the device audio track on the WebRTC transport, only after the server accepts audio and audio RTP arrives. Servers that send no audio keep working as before, and the `<video>` element never plays device audio.

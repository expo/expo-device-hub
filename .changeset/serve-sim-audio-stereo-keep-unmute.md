---
"@expo/serve-sim": patch
---

Play device audio in stereo in the browser preview: the WebRTC offer asks for stereo Opus, and playback keeps both channels. Audio that the viewer unmuted stays unmuted when the preview reconnects to the same device, for example after an ICE retry, a codec restart, or a switch to the Duo view. A page load or a different device still starts muted.

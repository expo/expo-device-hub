---
"@expo/serve-sim": minor
---

The serve-sim preview can play a simulator's audio when the server sends it over WebRTC. A new preview always starts muted. Click the speaker button to hear sound, and use the slider to set the volume. The browser remembers the volume, never the unmuted state. While the preview is muted and the device plays sound, moving bars show it. If the browser interrupts playback, the preview tries to resume it, and shows muted only if the browser refuses. With a server that sends no audio, the preview works as before and shows no audio control.

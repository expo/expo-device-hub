---
"expo-device-hub": minor
---

Send an Android emulator's audio output to a WebRTC viewer. When the viewer's offer asks for audio, serve-emu sends the emulator's sound as an Opus track on the same peer connection. Offers without audio get the same answer as before. Audio needs an ffmpeg build with libopus.

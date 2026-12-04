---
"expo-device-hub": minor
---

Stream live audio into an Android emulator's microphone over `/ws/microphone`, without a video session. Each binary frame holds a sample rate and mono 16-bit PCM. The newest socket, upload, or stop owns the microphone, and a socket that loses it gets a `mic-stopped` message before it closes.

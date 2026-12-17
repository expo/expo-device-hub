---
"expo-device-hub": minor
---

Retain one-shot Android emulator microphone clips at end-of-file for replay (`POST /api/microphone/replay`) and live loop toggling (`PATCH /api/microphone/audio?loop=true|false`), and add a bounded 240 ms resampling jitter buffer for live microphone streams.

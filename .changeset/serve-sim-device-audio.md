---
"@expo/serve-sim": minor
---

serve-sim can stream a simulator's audio to WebRTC viewers as an Opus track. It starts the audio tap helper (`dist/simaudio/serve-sim-audio-tap`) when the first viewer that accepted audio connects, and stops it after the last one leaves. serve-sim never opens the Mac's microphone or speakers. If the helper is missing or fails, `/webrtc/stats` reports audio as unavailable and video continues. Turn audio off with `--no-audio-output` or `SERVE_SIM_AUDIO_OUTPUT=0`. `SERVE_SIM_AUDIO_TAP_BIN` and `SERVE_SIM_AUDIO_TAP_LAUNCHER` select another helper or a launcher.

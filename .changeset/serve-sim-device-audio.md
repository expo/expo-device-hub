---
"@expo/serve-sim": minor
---

serve-sim can stream a simulator's audio to WebRTC viewers as an Opus track. It needs the audio tap helper, `dist/simaudio/serve-sim-audio-tap`, which a separate change adds to the package. Without the helper, `/webrtc/stats` reports audio as unavailable (`helper-missing`) and video works as before. serve-sim starts the helper when the first viewer that accepted audio connects, and stops it after the last one leaves. serve-sim never opens the Mac's microphone or speakers. Turn audio off with `--no-audio-output` or `SERVE_SIM_AUDIO_OUTPUT=0`. `SERVE_SIM_AUDIO_TAP_BIN` and `SERVE_SIM_AUDIO_TAP_LAUNCHER` select another helper or a launcher.

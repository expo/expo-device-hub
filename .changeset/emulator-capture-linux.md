---
"expo-device-hub": minor
"expo-emulator-capture": minor
---

Add opt-in emulator capture on Linux x86-64, requiring system x264 build 165 and glibc 2.38+. The capture worker reads frames back on the CPU, one post late; renderer-lock contention is still possible. The README covers launching with the agent without the Hub.

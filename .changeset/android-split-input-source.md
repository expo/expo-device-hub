---
"expo-device-hub": patch
---

Android emulators in gRPC screenshot mode have a new opt-in "Split" input source. Taps, swipes and touches go through emulator gRPC, so they need no adb call before each touch and rapid taps keep their timing. Keys, text and buttons still go through scrcpy, and input keeps the order in which you sent it.

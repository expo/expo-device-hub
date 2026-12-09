---
"expo-emulator-capture": patch
"expo-device-hub": patch
---

Add an opt-in Linux NVIDIA capture agent with CUDA frame copies and transforms and NVENC encoding, sharing the existing streaming and independent recording protocol. Enable it with `EXPO_EMULATOR_CAPTURE_BACKEND=nvidia npx expo-device-hub --experimental-emulator-capture`.

---
"expo-device-hub": patch
---

Android emulators now start with a gRPC token (`-grpc <console port + 3000> -grpc-use-token`). Recording, fold, and the microphone use that endpoint from boot, without enabling a gRPC port that has no token.

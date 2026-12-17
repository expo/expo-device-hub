---
"expo-device-hub": patch
---

Android emulators now start with a gRPC token (`-grpc <console port + 3000> -grpc-use-token`, or a free port when that one is taken). The `grpc-screenshot` stream, recording, and fold use that endpoint from boot, without enabling a gRPC port that has no token.

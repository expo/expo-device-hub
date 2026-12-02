---
"expo-emulator-capture": minor
"expo-device-hub": patch
---

Several Hubs can now stream and record the same emulator through the emulator capture agent. The agent (protocol 4) gives each consumer its own encoder and settings, up to four consumers for each emulator (hello reports `maxConsumers`), and still copies each frame once for all of them. No consumer replaces another. When every slot is in use, the agent refuses the new consumer: that Hub streams with gRPC, and its recording takes the stream's packets instead of failing.

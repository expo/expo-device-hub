# expo-emulator-capture

## 0.2.0

### Minor Changes

- 76c4037: Several Hubs can now stream and record the same emulator through the emulator capture agent. The agent (protocol 4) gives each consumer its own encoder and settings, up to four consumers for each emulator (hello reports `maxConsumers`), and still copies each frame once for all of them. No consumer replaces another. When every slot is in use, the agent refuses the new consumer: that Hub streams with gRPC, and its recording takes the stream's packets instead of failing.

### Patch Changes

- 90062b6: Add an opt-in Linux NVIDIA capture agent with CUDA frame copies and transforms and NVENC encoding, sharing the existing streaming and independent recording protocol. Enable it with `EXPO_EMULATOR_CAPTURE_BACKEND=nvidia npx expo-device-hub --experimental-emulator-capture`.

## 0.1.0

### Minor Changes

- 04ed6aa: Android recordings using emulator capture now continue through stream changes, rotations, and folds, and retain valid footage after capture interruptions. Use `npx expo-device-hub --platform android --experimental-emulator-capture --android-recording-directory ./recordings` to record at full resolution independently of the stream.
- 229a2bc: Add opt-in emulator capture on Linux x86-64, requiring system x264 build 165 and glibc 2.38+. The capture worker reads frames back on the CPU, one post late; renderer-lock contention is still possible. The README covers launching with the agent without the Hub.
- 01535ae: Add experimental emulator capture for Android emulators on macOS with Apple silicon. Turn it on with `--experimental-emulator-capture`, or with `EXPO_DEVICE_HUB_EXPERIMENTAL_EMULATOR_CAPTURE=1` for `expo start`. The Hub then installs the new `expo-emulator-capture` package, boots emulators with its agent and `-gpu host`, and streams them through the VideoToolbox hardware encoder as a new "Emulator capture" stream source, with scrcpy for input. It becomes the default source for emulators with the agent; other emulators use gRPC. The picture and touches follow rotation, and foldable emulators keep streaming when they fold or unfold. The stream source select shows the new source in every Hub, with the reason when it cannot be used. `@expo/hub-client` adds the `emulator-capture` source and the `unavailableModes` reasons.

---
"expo-device-hub": minor
"@expo/hub-client": minor
"expo-emulator-capture": minor
---

Android recordings using emulator capture now continue through stream changes, rotations, and folds, and retain valid footage after capture interruptions. Use `npx expo-device-hub --platform android --experimental-emulator-capture --android-recording-directory ./recordings` to record at full resolution independently of the stream.

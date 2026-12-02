---
"expo-device-hub": minor
---

Android: on an Apple silicon Mac that is not a virtual machine, the Hub now boots emulators with `-gpu host`, so they render on the Mac's GPU instead of a software renderer. Other hosts keep `-gpu auto`, and a `-gpu` in `EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS` still wins. On such a Mac, the "Live" status of an emulator that renders on the CPU shows in the warning color with a chevron, and opens details on using GPU rendering for better performance. Stream options now shows whether an Android device renders on the CPU or the GPU.

The renderer probe checks online Android devices directly, with a bounded adb lookup, without waiting for iOS simulator discovery or AVD metadata.

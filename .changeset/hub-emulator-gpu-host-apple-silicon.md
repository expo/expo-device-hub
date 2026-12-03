---
"expo-device-hub": minor
---

Android: on an Apple silicon Mac that is not a virtual machine, the Hub uses `-gpu host` for AVDs with no saved GPU settings, so they render on the Mac's GPU instead of a software renderer. Saved GPU settings (including Auto and GPU-disabled settings) are preserved; an unreadable configuration is left to the emulator. Other hosts default to `-gpu auto`, and a `-gpu` in `EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS` still wins. On such a Mac, the "Live" status of an emulator that renders on the CPU shows in the warning color with a chevron, and opens details on using GPU rendering for better performance. Stream options now shows whether an Android device renders on the CPU or the GPU.

The renderer probe checks online Android devices directly, with a bounded adb lookup, without waiting for iOS simulator discovery or AVD metadata. It recognizes GLES and initialized Vulkan rendering; ambiguous Vulkan devices remain Unknown. The CPU warning popover stays visible in narrow panels and shifts at viewport edges.

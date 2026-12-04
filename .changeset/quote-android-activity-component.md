---
"expo-device-hub": patch
---

Start the requested Android activity when its name contains `$`, such as a nested class like `.Settings$WifiSettingsActivity`. serve-emu now quotes the component it passes to `am start`, so the device shell no longer drops the `$` suffix and opens the outer activity.

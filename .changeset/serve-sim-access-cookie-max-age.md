---
"@expo/serve-sim": patch
"expo-device-hub": patch
---

Give the token gate's access cookie a one-day `Max-Age`, so a framed preview keeps it when iOS evicts Safari in the background and restores the tab, instead of showing the token prompt.

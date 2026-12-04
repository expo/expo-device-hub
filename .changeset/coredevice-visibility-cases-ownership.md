---
"@expo/serve-sim": patch
"expo-device-hub": patch
---

Take ownership of the CoreDevice visibility list that serve-sim reads when it creates the CoreDevice manager, so the list is released if CoreDevice allocates it.

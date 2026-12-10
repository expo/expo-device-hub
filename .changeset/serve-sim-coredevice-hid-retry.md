---
"@expo/serve-sim": patch
---

Keep looking up CoreDevice input on iOS for up to about 10 minutes when it is not ready at startup, and move touches and keys to it as soon as no touch, scroll, or key press is in progress. Before, serve-sim kept legacy input for the whole boot, and legacy input can be dropped once CoreDevice owns guest input. The preview now also updates its keyboard state when that move changes keyboard availability.

---
"@expo/serve-sim": patch
---

Keep looking up CoreDevice input on iOS when it is not ready at startup, and move touches and keys to it as soon as no touch, scroll, or key press is in progress. Before, serve-sim kept legacy input for the whole boot, so taps were silently dropped after CoreDevice took over input, for example after an Appium or XCTest session started. The preview now also updates its keyboard state when that move changes keyboard availability.

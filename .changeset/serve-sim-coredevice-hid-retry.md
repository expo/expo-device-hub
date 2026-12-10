---
"@expo/serve-sim": patch
---

Keep looking up CoreDevice touch input on iOS when it is not ready at startup, and move touches to it at the next gesture. Before, serve-sim kept legacy input for the whole boot, so taps were silently dropped after CoreDevice took over input, for example after an Appium or XCTest session started.

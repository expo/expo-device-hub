---
"expo-device-hub": patch
---

Stop a stream when its client disconnects from the standalone Hub. Under Bun, `bun run cli` kept log, metrics, and other streams running after the browser left. Routes now see the disconnect through `request.signal` under Node and Bun.

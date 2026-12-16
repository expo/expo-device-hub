---
"@expo/serve-sim": patch
---

Stop a serve-sim session without a separate withdrawal of the clipboard reader before the session release. On a simulator that starts processes slowly, for example after an iOS 27 boot, that withdrawal made the stop slower by three `launchctl` spawns under the device lock. The session release removes the reader together with the capability loader. The `dispose()` of `simMiddleware` accepts `{ releaseClipboard: false }` for a host that releases the whole session itself.

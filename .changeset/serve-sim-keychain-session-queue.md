---
"@expo/serve-sim": minor
---

Keep queued CLI Keychain writes in the current serve-sim session, discard them when it ends, and deliver them before app startup reads on first launch. Writes wait for confirmation by default, with `--no-wait` available for a queued receipt.

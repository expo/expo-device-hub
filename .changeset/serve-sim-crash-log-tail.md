---
"@expo/serve-sim": patch
---

Fix iOS Simulator crash `logTail` missing pre-crash app log lines when system daemon log bursts evict the `"all"` ring buffer or when `log stream` delivers pre-crash NDJSON records after the crash report's `captureTime`. Crash ingestion now checks the `"user-apps"` log ring first (falling back to `"all"`), `/crashes?tail=1` holds the `"user-apps"` ring, and `tailBefore` compares against each NDJSON record's `timestamp` when present.

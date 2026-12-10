---
"@expo/serve-sim": patch
---

Skip pre-`exec` `posix_spawn` children of `launchd_sim` and retry transient `EINVAL` during live `launchd_sim` task activation in the resident egress boot-identity probe.

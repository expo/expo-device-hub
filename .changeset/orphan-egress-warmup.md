---
"@expo/serve-sim": patch
---

Load the egress guard in pass-through mode when preparing a single fresh iOS Simulator with `--orphan`, so a local-egress job can turn on blocking at adoption. An enrolled warm server adopts its prepared Simulator only. Shut that boot down through the Simulator host controls.

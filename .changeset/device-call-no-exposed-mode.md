---
"@agentproto/runtime": patch
---

A call from a paired device on the app tool-call route now drops any `exposedToolsMode` a host passes through `appToolCallDeps`, so the exposed-tools branch stays closed to devices whatever the host sets.

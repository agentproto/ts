---
"@agentproto/sandbox": minor
"@agentproto/sandbox-box": minor
"@agentproto/sandbox-computer": patch
"@agentproto/sandbox-daytona": patch
"@agentproto/sandbox-e2b": patch
"@agentproto/sandbox-instabox": patch
"@agentproto/runtime": patch
---

`SandboxProvider.probe()` now reports a provider-neutral `SandboxStatus`
(`running`, `paused`, `stopped`, `failed`, `gone`) next to the verbatim
`state`, plus optional `endsAt` / `onTimeout` (filled by e2b). The box
provider gains a `probe()`, so the runtime can now tell whether a box sandbox
still exists. The conformance suite checks the new status.

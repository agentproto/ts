---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Modes table for `policy:` tool approval classes. A `tools.modes` pin on a new `policy:<name>` target applies to every app tool whose `approval` field references that policy, and the pinned mode wins over the approval policy's own answer: an `approve` (or deprecated `human`) pin asks through the approval engine even when the policy allows, a `bypass` pin runs without a verdict even when the policy would ask (an explicit `deny` verdict from the action gate still applies), `auto` runs without a prompt. With no pin, a `policy:` tool consults the approval policy as before — the daemon now supplies one (`defaultToolApprovalPolicy`), which answers `approve`, so an unset `policy:` tool asks instead of failing with "not configured". `tool_modes_get`/`tool_modes_set` and `agentproto tool-modes` accept the `policy:` target.

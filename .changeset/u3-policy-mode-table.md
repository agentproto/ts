---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Modes table for `policy:` tool approval classes. A `tools.modes` pin on a new `policy:<name>` target applies to every app tool whose `approval` field references that policy, and the pinned mode wins over the approval policy's own answer: an `approve` (or deprecated `human`) pin asks through the approval engine even when the policy allows, a `bypass` pin runs without a verdict even when the policy would ask (an explicit `deny` verdict from the action gate still applies), `auto` runs without a prompt.

With no pin, the policy's answer governs as before — provided a policy is supplied. Visible change: a `policy:<name>` tool no longer fails with `approval policy ... is not configured` when none is supplied. The daemon now supplies `defaultToolApprovalPolicy` (it answers `approve`, the daemon ships no policy engine yet) at every approval site, so the same call previously refused outright now asks for a human approval and never runs without one. A caller passing no policy at all still gets the fail-closed refusal. `tool_modes_get`/`tool_modes_set` and `agentproto tool-modes` accept the `policy:` target.

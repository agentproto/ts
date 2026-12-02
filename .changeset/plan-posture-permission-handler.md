---
"@agentproto/harness": patch
---

Fix a claude-code session started with `posture: "plan"` (or `read-only`) still writing files. The canonical posture set the plan permission mode in the isolated config, but the ACP arm only chose its plan-aware permission handler from the legacy `config.mode`, so it fell back to auto-allow and approved Claude Code's plan-exit request, which escalated out of plan. The arm now receives `plan` whenever the resolved permission mode is plan, so the exit request is rejected and the session stays in plan.

---
"@agentproto/harness": patch
---

Fix a claude-code session started with `posture: "plan"` (or `read-only`) still writing files. Claude Code asks for permission on a Write, Edit or Bash call even in plan mode, and the plan-aware permission handler approved every request except the plan-exit one, so the write went through. The handler now approves only read-only requests (read, search, fetch, think) and rejects the rest, and the arm uses it whenever the canonical posture resolves to plan, not only for the legacy `config.mode`.

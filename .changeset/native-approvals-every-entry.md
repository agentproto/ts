---
"@agentproto/runtime": minor
---

A native tool declared `access: "approve"` (`tools/native-exposure/declarations.ts`) now meets its approval on every entry: `/mcp` and `POST /tools` with or without a session (so `agentproto call` too), a cron job's `kind: "tool"` action and a workflow step, including a run nobody started. The approval pins the tool and its arguments: a yes given for other arguments is not used, and the call asks again.

Observation is the default: such a call runs as before and is counted at `GET /identity` under `nativeApprovals`, per tool, entry and outcome (counts only: no session id, nothing about the arguments). Starting the daemon with `AGENTPROTO_NATIVE_APPROVALS=enforce` makes each call wait for a person; a call nobody approves answers `approval_required` on MCP, REST and the CLI alike. Read the counts before switching. No native tool is declared `approve` yet, so nothing changes until one is.

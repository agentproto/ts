---
"@agentproto/runtime": minor
---

A cron job whose action is a daemon tool now runs with the rights of the session that created it: it is refused at creation, and again at each fire as a failed run, when that session's recorded restrictions or refusals forbid the tool (error code `tool_refused_for_principal`), or when the session is gone. A `kind:"agent"` action is judged as `agent_start` the same way. An operator job runs as before. Workflow tool steps now run under the contract the tool declares (a native tool's declaration or an app's `exposes.tools` line) instead of a blanket "no effect, no approval": a step on an app tool declared `access: approve` asks for approval before it runs. A tool with no declaration keeps the old contract. A tool step of a workflow started by a session is refused when that session's recorded tool lists (allow, deny, profile) exclude the tool; with no known starting session nothing changes.

---
"@agentproto/runtime": minor
---

A cron job whose action is a daemon tool now runs with the rights of the session that created it: it is refused at creation, and again at each fire as a failed run, when that session's recorded restrictions or refusals forbid the tool (error code `tool_refused_for_principal`), or when the session is gone. A `kind:"agent"` action is judged as `agent_start` the same way. An operator job runs as before. A tool step of a workflow started by a session (a daemon tool or a tool an app bundles) is refused when that session's recorded tool lists (allow, deny, profile) exclude the tool (for an app tool, every name it is reachable under); a session that is gone refuses the step, and with no known starting session nothing changes.

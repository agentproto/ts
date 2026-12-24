---
"@agentproto/runtime": patch
---

The answer to an approval request now reaches the conversation that asked, and only that one.

The wake no longer falls back to the newest live session carrying the same agent label: the target is the session that asked, or its continuation the daemon proved. A conversation a daemon restart left stopped is restarted in place and told, unless it was closed on purpose or archived. A silent Desktop conversation whose inbox is still open stays reachable. A notice that cannot be sent, or that the recipient refuses, is logged instead of dropped.

`approval_request` now wakes the calling session by default (`wake: false` opts out) and reports `wakeSet: false` with a reason for a caller with no proven session. `POST /approvals` no longer takes the wake target from the body and says so in the response (`wakeIgnored`). The notice now names the author, the outcome and the scope, and quotes the title and the reason as bounded data, not as instructions.

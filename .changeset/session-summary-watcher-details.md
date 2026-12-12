---
"@agentproto/runtime": patch
---

Session summaries now carry `watcherDetails` (omitted when nobody is waiting), so a list reader can name the supervisor waiting on a session. A sentinel watch whose subjects mix a wildcard with precise ones now also lists a broad `waitingOn` entry next to its precise targets.

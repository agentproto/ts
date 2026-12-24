---
"@agentproto/runtime": patch
---

HTTP write routes go through one browser-origin check by default. A route is exempt only when it has its own gate; the exemptions are listed with their reasons in `http/write-origin-exemptions.ts`.

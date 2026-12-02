---
"@agentproto/runtime": minor
---

Let a root session, or one sharing the row's workspace, write first to a Claude Desktop conversation (`claude-desktop` or `cc:<id>`): new rule `messaging.externalInbound`, delivered capped at steer with `recipientUnverified` in the result; every other pair keeps the existing refusal. `session_list` (and `GET /sessions`) gain `includeExternal` / `kind: "external"` to list those conversations with `externalHost` and `lastSeenAt`.

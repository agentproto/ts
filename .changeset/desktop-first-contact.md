---
"@agentproto/runtime": minor
---

Let a root session, or one sharing the row's workspace, write first to a Claude Desktop conversation (`claude-desktop` or `cc:<id>`): new rule `messaging.externalInbound`, delivered capped at steer with `recipientUnverified` in the result; every other pair keeps the existing refusal. `session_list` (and `GET /sessions`) gain `includeExternal` / `kind: "external"` to list those conversations with `externalHost` and `lastSeenAt`.

`session_list {includeExternal:true}` also describes each `cc:<id>` row as Claude Desktop shows it (`desktop`: title, cwd, repo, last activity, last message snippet), and `message_send` accepts `to: "title:<text>"`, resolved to the single matching Desktop conversation (an ambiguous or unregistered title is refused, never guessed).

---
"@agentproto/cli": minor
---

The `sessions` table now reads the shared session status classifier. Output changes: a session with passive waits shows `◐` and a `waits: <label> +N` suffix, an idle session flagged as awaiting input shows `?` and `idle-awaiting`, a session with pending background tasks and no wake-up path shows `◌` and `bg-unwatched`, a silent turn shows `stalled`, and the table ends with a totals line computed by `countSessions`.

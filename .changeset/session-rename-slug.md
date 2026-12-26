---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

`session_rename` takes a `newSlug`: the session's addressable handle, slugified and set as written (`slug` keeps addressing the target, like `sessionId` and `idOrName`). A slug another session holds, live or stopped, is refused with `slug_taken` and the holder's state, never bent into `-2`. `PATCH /sessions/:id` takes a `slug` body field with the same rule and answers 409 `slug_taken`. `POST /sessions/agent` takes a `slug` and `agentproto sessions start` takes `--slug`, with the `sessions terminal` collision rule (a live holder makes it `-2`, a stopped holder's handle is reused). `agentproto sessions terminal` takes `--slug`, with `--name` kept as an alias; the request carries both `slug` and `name`, so `--name` keeps working against a daemon that predates `slug`.

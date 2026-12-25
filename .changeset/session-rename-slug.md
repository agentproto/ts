---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

`session_rename` takes a `slug`: the session's addressable handle, slugified and set as written. A slug a live session already holds is refused with `slug_taken` (it is no longer bent into `-2` on an explicit rename); a stopped session gives its handle up. In `session_rename` the `slug` argument is now the new slug, so the session is addressed with `sessionId` or `idOrName`. `agentproto sessions terminal` takes `--slug`, with `--name` kept as an alias.

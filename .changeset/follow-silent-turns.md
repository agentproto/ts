---
"@agentproto/runtime": minor
---

Session follows gain a generic silent-turn notion: with `skipEmptyTurns` (default true), a completed turn whose whole final message matches a configured marker text or that called a configured marker tool is dropped like an empty turn. Markers are never hardcoded: set them daemon-wide in `follow.silentTurns.texts` / `follow.silentTurns.tools` or per follow with `silentTurns` on `session_follow` (unioned). Questions, errors, interrupted and awaiting-input turns, and PR events are never hidden.

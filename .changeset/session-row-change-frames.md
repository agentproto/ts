---
"@agentproto/runtime": minor
---

`GET /events` now carries `session.updated` frames for list-row changes (rename, pin, awaiting-input changes and an empty patch on resume) and `session.reordered` frames for pinned-group reorders. Renames always carry `title`, `label` and `slug`, with `null` meaning cleared. A client applies `patch` to its held row and reads `GET /sessions/:id` on an empty or unknown patch; clearing `awaitingInput` still comes from the existing `session.state` frame.

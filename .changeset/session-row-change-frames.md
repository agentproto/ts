---
"@agentproto/runtime": minor
---

`GET /events` now carries `session.updated` frames for list-row changes (rename, pin, awaiting-input changes and an empty patch on resume) and `session.reordered` frames for pinned-group reorders. Renames always carry `title`, `label` and `slug`, with `null` meaning cleared. On `session.reordered`, `ids` is the requested order; pinned sessions not listed keep their relative order after the listed ones, and clients re-read `GET /sessions` for the full pinned order. A newly pinned session is appended at the end of the pinned group. A client applies `patch` to its held row and reads `GET /sessions/:id` on an empty or unknown patch; `session.updated` patches carry the new `awaitingInput` value (true on `session:awaiting-input`/flag, false on a question answer or a permission resolution); it also becomes false whenever a `session.state` frame reports `busy: true` or `awaitingInput: false`.

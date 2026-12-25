---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

A catalog entry can now list the apps its app depends on: a new optional `dependencies` field (`[{ id, version?, optional? }]`). `agentproto app pack --release --entry` writes it from the app's `requires.apps` (ids, version ranges and `optional` only; never the workflows or tools it may call). An entry without the field is unchanged, and an older daemon ignores it. `app_catalog` returns the field, and `agentproto catalog verify` refuses an entry that depends on itself or names the same app twice.

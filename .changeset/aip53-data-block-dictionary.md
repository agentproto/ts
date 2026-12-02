---
"@agentproto/app": minor
"@agentproto/runtime": minor
"@agentproto/cli": minor
"create-agentproto-app": minor
---

AIP-53 lot A7: the `data` block and its DATA.md dictionary.

`@agentproto/app` reads and validates the new `data` keys (`dictionary`, `config { example, file }`, `seed`, `enforce`), parses the DATA.md `entries` header (top-level `path` + `durability: durable | cache | secret`) and exposes the matching helpers. `@agentproto/runtime` refuses a NEW install whose declared `data` block has no readable dictionary (an already-installed app keeps its installation with an alert), reads the dictionary at write time (`enforce: warn` logs and reports a warning, `strict` refuses an undeclared top-level entry), never returns a `secret` entry from `app_data_read`, and copies `data.seed` into the data dir at first initialization without overwriting on replay. `@agentproto/cli` applies the same dictionary rule in `app validate`. The `create-agentproto-app` trame template ships its dictionary at `.agentproto/DATA.md` with the new `entries` header.

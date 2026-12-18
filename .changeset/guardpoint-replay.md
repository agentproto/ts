---
"@agentproto/guardpoint": minor
---

Add corpus loading, replay reports with gates, and the `guardpoint replay` CLI.
The optional `maxFpRateUpper95` manifest field sets the replay false-positive
ceiling; `replay()`'s option and the CLI `--max-fp-rate` flag override it.

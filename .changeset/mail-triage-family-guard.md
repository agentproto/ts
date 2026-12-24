---
"@agentproto/apps": minor
---

Mail Triage: a rules family can set `guard: false` to drop the guard terms from its query (the never-file exclusions always apply; reported as `guard_applied` by `mailtriage.rules.get`) and carry an optional `label_id` (trimmed, `null` means unset); the data dictionary describes the planned `rules-log.json` and `rules-pending.json`.

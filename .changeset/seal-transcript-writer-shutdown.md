---
"@agentproto/runtime": patch
---

Seal the transcript writer after `closeAll()` so a turn loop unwinding after registry shutdown cannot recreate a session directory or reopen `events.jsonl`, fixing the `ENOTEMPTY` teardown race in prompt-steering delivery tests.

---
"@agentproto/runtime": patch
"@agentproto/cli": patch
---

Two review follow-ups from the throughput work.

A window's visible-output count is only derivable from a declared split when the record also carries the output it splits: the writer records no `textTokens` for a record without `tokensOut`, and the rollup now refuses that baseline the same way instead of reading it as 0 — a 0 denominator would divide the window by the session's lifetime count, which is the bug the per-snapshot baseline exists to prevent. Rates that carry their own deltas stay measured; only coverage is withheld.

The overlap regression test for the `mistral-vibe` reader now reproduces the race it guards. It primes the incremental cache with a first read, appends one completion, then overlaps two reads and asserts the total advances by exactly that completion — and that a third read changes nothing. Previously both calls started from an empty cache, where the pre-fix reader (`previous ?? fresh`) gave each its own state, so the double-fold could not manifest and the test passed against the bug too. (The `@agentproto/cli` entry is this test-only change.)

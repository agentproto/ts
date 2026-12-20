---
"@agentproto/runtime": patch
---

The `usage_rollup` collector no longer re-streams every session transcript on each call. `readUsageSnapshots` keeps each session's projected `usage_snapshot` records and consumed byte offset in memory — invalidated on file replacement, truncation, or a same-size in-place rewrite — and reads only the appended tail on later rollups, scanning raw chunks for `usage_snapshot` lines instead of decoding every line. After warm-up an unchanged transcript costs one `stat` and zero disk reads, while a newly appended snapshot is visible to the next rollup. Totals, filters, and archived/durable sessions are unchanged.

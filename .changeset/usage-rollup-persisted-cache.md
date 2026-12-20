---
"@agentproto/runtime": patch
---

The incremental `usage_snapshot` projection used by `usage_rollup` is now persisted to a versioned, atomically written cache file under the transcript base directory. After a daemon restart, the first rollup loads that cache (validating each session's `dev`/`ino`/`size`/`mtime`/`ctime` and a small prefix sample before trusting its offset) and reads only appended tails instead of re-streaming every unchanged transcript. Truncation, same-size in-place rewrites, larger replacements, deletion, malformed input, and an unknown/corrupt cache version all fall back to a full read. Rollup totals, filters, archived/durable sessions and enrichment are unchanged.

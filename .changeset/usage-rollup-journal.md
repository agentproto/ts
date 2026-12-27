---
"@agentproto/runtime": minor
---

`usage_rollup` (the MCP tool and `GET /usage/rollup`) now reads the local usage journal as its snapshot source, with a per-session fallback to the durable transcripts for sessions the journal has never seen, so existing history keeps counting until it is imported. The journal reader validates each record, deduplicates by `eventId`, groups snapshots by session and caches parsed day files by their live stat identity; the rollup joins the descriptor attribution for profile, harness and session type, and applies the same profile/subtree filters as the transcript path. The transcript-only collector remains available as `collectTranscriptSnapshots`.

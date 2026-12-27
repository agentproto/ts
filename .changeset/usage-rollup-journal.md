---
"@agentproto/runtime": minor
---

`usage_rollup` (the MCP tool and `GET /usage/rollup`) now also reads the local usage journal. Both sources are merged per session and deduplicated by snapshot timestamp, so a session that spans the journal's introduction keeps its pre-journal baseline from the transcript while a journal-only snapshot is still counted, and existing history keeps counting until it is imported. The journal reader validates each record, deduplicates by `eventId`, groups snapshots by session and caches parsed day files by their live stat identity; the rollup joins the descriptor attribution for profile, harness and session type, never aliases a journal `account` to `profileRef`, and applies the same profile/subtree filters as the transcript path. The transcript-only collector remains available as `collectTranscriptSnapshots`.

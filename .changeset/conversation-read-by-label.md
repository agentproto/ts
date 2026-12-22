---
"@agentproto/runtime": minor
---

Read the conversation of a label across sessions. `transcript_read` takes `label`, `fromTime`, `untilTime`, `roles` and `cursor` and returns user prompts and final answers of every session that carried the label (live, ended or cold, any harness), resumable with `nextCursor`. New read-only `GET /transcripts/turns` serves the same turns in full, paged.

---
"@agentproto/runtime": patch
---

Reading a label's conversation with a start time (`GET /transcripts/turns?label=&since=`, `transcript_read` with `label` and `fromTime`) no longer reads the sidecar of every session on disk: it reads only the sessions whose transcript may hold something since then. A transcript copied or restored with an old modification date is no longer skipped by the window. `sessions` in the answer may leave out sessions that are only on disk and were not written since the start. The full scan of the session store is now reused for 30 seconds after it ends, so a scan slower than that is reused too.

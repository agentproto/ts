---
"@agentproto/runtime": patch
---

Lookups over past sessions no longer read every session directory of the store. The daemon keeps a catalog of its sessions in one file (`.session-catalog.jsonl` in the sessions directory), built once from the sidecars and kept up to date as sessions are written, forgotten or removed. A `session_list` whose `q` matches nothing live, `session_search`, `GET /sessions?includeCold=true`, the session report and the usage rollup read that file instead of one sidecar per session, and a conversation read by session id (`GET /transcripts/turns`, `transcript_read`) reads only that session and its lineage. On a store of 3,000 sessions, each of these calls touched about 6,300 files once its 30 s cache had expired; it now touches 2 to 4.

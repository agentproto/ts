---
"@agentproto/runtime": patch
---

Searching past sessions is faster on a large store, above all when several agents search at once. `session_search`, `session_list` and `GET /sessions?includeCold=true` now test each row against the caller's query first, and re-check on disk only the rows that match.

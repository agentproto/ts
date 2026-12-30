---
"@agentproto/runtime": patch
---

`session_list` and `GET /sessions` with `ids` no longer read the whole session store when one of the named sessions is not in memory: only the named sessions' files are read. On a store of 100k sessions the call took 25 to 50 seconds.

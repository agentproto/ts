---
"@agentproto/runtime": patch
---

The usage rollup now reads the durable store, not just the registry. `collectSessionSnapshots` unions the sessions the daemon holds in memory with the on-disk `<sessions>/<id>/index.json` sidecars it is no longer holding — another machine's sessions, rows dropped by the boot-history cap, sidecars never re-registered after a restart — so spend that was really incurred no longer vanishes from `total`. A session seen from both sides counts once (the registry row wins, it carries the live attribution), `onlyIds`/`profileRef` still apply to the union, and archived rows still count. Snapshots keep coming from the same `usage_snapshot` reader; an index's cumulative `costUsd` is never substituted for them, because it carries no baseline and would report a session's lifetime spend as in-window. The disk side reuses the cold-list scan and its existing `COLD_TTL_MS` (30 s) cache, so a rollup does not re-read thousands of sidecars per call.

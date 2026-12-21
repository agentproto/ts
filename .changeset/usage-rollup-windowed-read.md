---
"@agentproto/runtime": patch
---

`usage_rollup` and `GET /usage/rollup` no longer read every session sidecar on the host for a short window: only sessions whose transcript was modified inside the window are read (one `stat` per transcript instead of one sidecar parse), and the persisted usage-snapshot cache ceiling is raised from 32 to 128 MiB so a large store no longer outgrows it and falls back to a full re-read.

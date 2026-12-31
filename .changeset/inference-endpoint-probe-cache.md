---
"@agentproto/inference-endpoint": patch
---

GET /v1/models no longer stalls on an offline model server. Forge's `/models` probe is now cached for 30s (negative results included) with a 1.5s timeout (`FORGE_MODEL_PROBE_TIMEOUT_MS`), keyed on the resolved forge base URL so a changed `FORGE_BASE_URL` misses the old entry, and forge plus every named endpoint are probed concurrently instead of one after the other. With forge and one named endpoint offline, /v1/models used to take ~5s; it now costs at most the slowest single probe per cache window. An unreachable server still appears with `reachable:false` in GET /v1/endpoints, and logs one warning per cache window rather than one per request.

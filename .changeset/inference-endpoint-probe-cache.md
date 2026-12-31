---
"@agentproto/inference-endpoint": patch
---

GET /v1/models no longer stalls on an offline model server. Forge's `/models` probe is now cached for 30s (negative results included) with a 1.5s timeout (`FORGE_MODEL_PROBE_TIMEOUT_MS`), and forge plus every named endpoint are probed concurrently instead of one after the other. With forge and one named endpoint offline, /v1/models used to take ~5s; it now costs at most the slowest single probe per cache window.

Cache keys cover everything that can change in-process, so a rotated `FORGE_BASE_URL` or credential, or an edited endpoint `baseUrl`, misses the old entry rather than serving the previous server's ids (the credential enters the key as a short SHA-256 fingerprint, never the secret). Concurrent calls during a cold cache share one in-flight probe — so a discovery burst costs one upstream request and, when a server is unreachable, one warning line per 30s window, not one per request. A cache window now starts when the probe resolves, so a slow probe no longer shortens it.

An unreachable server still appears with `reachable:false` in GET /v1/endpoints; its models are simply left out of /v1/models.

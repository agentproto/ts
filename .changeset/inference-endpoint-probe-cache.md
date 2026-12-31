---
"@agentproto/inference-endpoint": patch
---

GET /v1/models no longer stalls on an offline model server. Forge's `/models` probe is now cached for 30s (negative results included) with a 1.5s timeout (`FORGE_MODEL_PROBE_TIMEOUT_MS`), and forge plus every named endpoint are probed concurrently instead of one after the other. With forge and one named endpoint offline, /v1/models used to take ~5s; it now costs at most the slowest single probe per cache window.

The probe timeout is now an **absolute deadline**, not a socket inactivity timeout: a slow DNS lookup, a slow connect, or a server dribbling a chunk every second used to keep the probe open arbitrarily long (each byte reset `req.setTimeout`). One timer covers the whole probe and is cleared on every terminal path. The request is constructed before the timer is armed, and a synchronous construction failure (`http.request` throws `ERR_INVALID_CHAR` on a credential holding a newline or a non-Latin1 character) resolves `{ok:false}` instead of rejecting and leaving an armed timer behind.

Two log/cache-key hardening changes, both secret-related:

- The "did not answer its /models probe" warning logs a URL rebuilt from the parsed upstream (scheme, host, port, path prefix) — never the raw configured `baseUrl`. `parseEndpointsConfig` accepts `https://user:secret@host/v1` and `?api_key=…`, which `parseUpstreamUrl` silently drops, so the raw value could have put a secret in the log that the request itself never carried.
- Cache keys cover everything that can change in-process: the sanitized base URL plus a short SHA-256 fingerprint of the credential (never the secret). A rotated `FORGE_BASE_URL`, a rotated credential, or an edited endpoint `baseUrl` misses the old entry instead of serving the previous server's ids for the rest of the window.

Concurrent calls during a cold cache share one in-flight probe — so a discovery burst costs one upstream request and, when a server is unreachable, one warning line per 30s window, not one per request. A cache window now starts when the probe resolves, so a slow probe no longer shortens it.

GET /v1/endpoints stays uncached by design and probes sequentially. Its own budget, `ENDPOINT_HEALTH_PROBE_TIMEOUT_MS`, equals the /v1/models named-endpoint budget so that a slow-but-up endpoint is never listed by /v1/models and reported `reachable:false` by health; forge keeps the short `FORGE_MODEL_PROBE_TIMEOUT_MS` on both surfaces. An unreachable server still appears there with `reachable:false`; its models are simply left out of /v1/models.

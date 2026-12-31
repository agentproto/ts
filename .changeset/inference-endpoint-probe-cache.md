---
"@agentproto/inference-endpoint": patch
---

GET /v1/models no longer stalls on an offline model server. Forge's `/models` probe is now cached for 30s (negative results included) with a 1.5s timeout (`FORGE_MODEL_PROBE_TIMEOUT_MS`), and forge plus every named endpoint are probed concurrently instead of one after the other. With forge and one named endpoint offline, /v1/models used to take ~5s; it now costs at most the slowest single probe per cache window.

The probe timeout is an **absolute deadline**, not a socket inactivity timeout: a slow DNS lookup, a slow connect, or a server dribbling a chunk every second used to keep the probe open arbitrarily long (each byte reset `req.setTimeout`). One timer covers the whole probe and is cleared on every terminal path. The request is constructed before the timer is armed, and a synchronous construction failure (`http.request` throws `ERR_INVALID_CHAR` on a credential holding a newline or a non-Latin1 character) resolves `{ok:false}` instead of rejecting.

Cache and in-flight entries are keyed on an unambiguous JSON tuple — kind, target, credential fingerprint — so a forge URL and a named endpoint can never produce the same key (a plain string concatenation could, which let one server's in-flight result be served for the other). Keys cover everything that can change in-process: the sanitized base URL plus a short SHA-256 fingerprint of the credential (never the secret), so a rotated `FORGE_BASE_URL`, a rotated credential, or an edited endpoint `baseUrl` misses the old entry. Each probe records the cache generation it started in: a probe that resolves after a reset neither repopulates the fresh cache with a stale result nor evicts an in-flight entry owned by a newer probe.

Concurrent calls during a cold cache share one in-flight probe, so a discovery burst costs one upstream request and, when a server is unreachable, one warning line per 30s window rather than one per request. A cache window starts when the probe resolves, so a slow probe no longer shortens it.

No warning prints a raw URL: probe warnings log a URL rebuilt from the parsed upstream, and the pre-existing invalid-`baseUrl` warnings in config loading now run the configured value through `redactUrl()`, which strips userinfo and query textually before falling back to the parsed form — the malformed-URL case is exactly the one with no parsed form to rebuild from.

GET /v1/endpoints stays uncached by design and probes sequentially, at the same per-target budget as /v1/models: forge keeps the short `FORGE_MODEL_PROBE_TIMEOUT_MS`, a named endpoint keeps the listing budget, so health and listing agree on what `reachable` means. An unreachable server still appears there with `reachable:false`; its models are simply left out of /v1/models.

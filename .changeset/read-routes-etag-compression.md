---
"@agentproto/runtime": minor
---

Add strong ETags, conditional 304 responses and br/gzip compression to `GET /devices`, and weak ETags plus conditional 304/compression to `GET /permissions`. The `/permissions` ETag ignores the volatile `ageMs` field and is therefore weak, while the response body is unchanged.

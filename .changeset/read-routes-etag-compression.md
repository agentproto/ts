---
"@agentproto/runtime": minor
---

Add strong ETags, conditional 304 responses and br/gzip compression to `GET /permissions` and `GET /devices`. The `/permissions` ETag ignores the volatile `ageMs` field so repeated reads still validate, while the response body is unchanged.

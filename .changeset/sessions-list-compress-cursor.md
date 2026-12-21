---
"@agentproto/runtime": patch
---

`GET /sessions` now compresses its response (brotli/gzip per `accept-encoding`, same negotiation as the session events route) and `?limit=N` returns a `nextCursor` (resume with `?cursor=`), so the list can be walked page by page. Responses without `limit` and without `fields` are unchanged apart from the encoding.

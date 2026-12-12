---
"@agentproto/model-catalog": patch
"@agentproto/catalog-sync": patch
---

Regenerate the native Anthropic price table from the public pricing page (keyless): every row now carries `cacheWrite1hMultiplier`, so 1-hour cache writes on native Claude routes are no longer billed at the 5-minute rate. Correct the Requesty generator comments: its `/v1/models` endpoint is public.

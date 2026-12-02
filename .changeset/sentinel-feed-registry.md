---
"@agentproto/sentinel": minor
---

Add the feed registry and the optional source-adapter capabilities of AIP-60 (feeds). A feed (`github:owner/repo`) now owns the repository hook (route key, hook id, secret, address), a persisted health state, a catch-up cursor, the ingress owner and a bounded natural-key dedup window, in `sentinel-feeds.json` (0600). The previous `sentinel-webhooks.json` is migrated on first load without losing a route key or a secret, and is left untouched; the webhook provider and `WebhookHookStore` keep their API. `SentinelProviderHandle` gains optional capabilities (`feedKey`, `naturalKey`, `retentionMs`, `expectedCadenceMs`, `deliveryHealth`, `redeliver`, `catchUp`, `snapshotPoll`, `ping`); a provider that declares none behaves as before. `SentinelEvent` gains `replayed`: a replayed event never resumes a dead session (it is parked or routed to a live parent), only triggers delivery, and one sentinel's replayed events are grouped into a single notice.

---
"@agentproto/sentinel": minor
"@agentproto/runtime": patch
---

New built-in sentinel provider `generic-webhook`: a second source on the feed layer, for any emitter that can sign its requests. The HMAC signature is mandatory, each request is journaled, and the provider declares no delivery history, redelivery or catch-up. The feed is shown `unverified` unless an expected cadence is declared; with one, and once delivery supervision is enabled, silence turns it `suspect`, then `degraded`. Sentinels sharing one `hook:<name>` feed each receive every event.

The `list_sentinel_adapters` tool doc lists the new provider.
The provider points the emitter at the daemon's public address (refreshed on attach), and an optional expected cadence is read from `AGENTPROTO_GENERIC_WEBHOOK_CADENCE_MS`.

A generic `hook:<name>` feed with a subscription is now supervised by the daemon wiring (silence detector, no source call).

A source with neither delivery history nor catch-up now gets an explicit feed gap after a known outage (nothing is replayed or invented).

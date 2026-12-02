---
"@agentproto/runtime": minor
"@agentproto/sentinel": minor
---

Wire feed continuity into the daemon (AIP-60 feeds), when `daemon.deliverySupervision.enabled` is on. The tunnel registry's changes and the ingress proof now re-evaluate every push feed: a lost address degrades the feed at once and holds redelivery, a machine with no public address is `poll-only` without alerts, and a returning address re-attaches the sentinels, re-points the hooks and recovers the history since the last healthy moment. A boot pass catches up what a daemon stop missed. A verified inbound request now persists the feed's `lastIngressAt`. The sentinel runtime gains `reattach()`, the continuity controller gains an `evaluate({ boot })` mode, and a stretch the source could not give back raises an `ingress.gap` alert.

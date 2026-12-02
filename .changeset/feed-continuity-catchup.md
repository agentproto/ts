---
"@agentproto/sentinel": minor
---

Feed continuity after an outage (AIP-60 feeds). A feed now persists `lastHealthyAt`, `lastIngressAt` and `lastGap`. A new `createFeedContinuity` controller moves a feed to `degraded` at once when its designated public address is gone, shows a machine with no public address as `poll-only` (never alerted, left on its own when an address appears), and on return re-points the held subscription then recovers the history since the last healthy moment: the source's failed or missing deliveries are asked for again and arrive marked `replayed`; a stretch older than the source's retention is covered by a snapshot plus an explicit gap handed to the subscribers. The delivery supervisor gains `check(feedKey, { sinceMs })` and a `hold` predicate, and the webhook provider marks events it asked the source to redeliver as `replayed`.

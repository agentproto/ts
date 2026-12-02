---
"@agentproto/runtime": minor
"@agentproto/sentinel": minor
---

Shared fallback poller of a feed (AIP-60 feeds): one snapshot poll per feed per minute — never one per sentinel — while the feed's push cannot carry the events (`degraded`, `recovering`, `poll-only`, or no push subscription). Every sentinel watching the feed's scope (`github:o/r`, `github:o/r#N`, `github:o/r*`) is served by that one snapshot and filtered by its own matcher; `local-gh` sentinels are now served by the feed poller instead of polling individually (their feed is fallback-active for them even when its push is healthy, and a feed record is ensured for them), and `sentinel_poll_now` goes through the feed and respects its floor. A global ceiling of 120 fallback polls per hour per source identity is shared across feeds (a feed whose every subscriber is dead is never polled — a snapshot delivered to nobody spends the budget for nothing), and the 15-minute rate-limit backoff is kept. A watcher whose delivery failed holds the feed's snapshot baseline (`pollCursor`), so the events are re-offered next tick (at-least-once, like the poll/ack path).

---
"@agentproto/runtime": minor
"@agentproto/sentinel": minor
---

Shared fallback poller of a feed (AIP-60 feeds): one snapshot poll per feed per minute — never one per sentinel — while the feed's push cannot carry the events (`degraded`, `recovering`, `poll-only`, or no push subscription). Every sentinel watching the feed's scope (`github:o/r`, `github:o/r#N`, `github:o/r*`) is served by that one snapshot and filtered by its own matcher; `local-gh` sentinels are now served by the feed poller instead of polling individually, and `sentinel_poll_now` goes through the feed and respects its floor. A global ceiling of 120 fallback polls per hour per source identity is shared across feeds, with feeds that have live subscribers polled first, and the 15-minute rate-limit backoff is kept. The per-feed snapshot baseline is persisted (`pollCursor`) so a restart resumes the diff instead of re-baselining over a change.

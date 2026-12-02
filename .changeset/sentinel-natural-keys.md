---
"@agentproto/sentinel": minor
"@agentproto/runtime": minor
---

Deduplicate push and snapshot reports of one GitHub fact (AIP-60, feeds: natural key and `replayed`). The repository-scope snapshot of `local-gh` now also reads `closedAt`, `merged`, each review's `databaseId` and the head commit's check suites (app and workflow) in the same GraphQL query, and exposes `snapshotPoll(feed, cursor)`, whose events are marked `replayed`. Push events carry `closed_at` and `review_id`. A table of natural keys (opened, ready, closed, synchronize, review, CI suites) is shared by the `webhook` and `local-gh` providers, and the runtime consults the feed's persisted `seenNatural` window before the per-sentinel `seen` check and before any delivery side effect; a key is recorded only once the event is settled, so a failed delivery is retried. The daemon wires the shared feed registry into the sentinel runtime. A fact without a recognisable twin (comments, reopened PRs) is still delivered. Natural keys cover the repository-scope snapshot only; a PR-scoped `local-gh` watch (one `gh pr view` per PR) is unchanged and does not dedupe against the webhook.

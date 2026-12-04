---
"@agentproto/runtime": minor
"@agentproto/sentinel": minor
---

Webhook subscriptions now carry the same cursor as `events/poll` and `events/stream`, and can be replayed from it.

Each delivered envelope and each `events/subscribe` answer holds a cursor in the poll format: a watermark that never passes a delivery still pending or dead after its retries. Subscribing (or refreshing) with a cursor from any mode replays the journal after it through the outbox, in order and under the original event ids, so a receiver that dedups by id sees no duplicates. A refresh with an old cursor does not resend what was delivered. The binding is stored next to the journal and survives a restart. Event types without a journal keep `cursor: null`.

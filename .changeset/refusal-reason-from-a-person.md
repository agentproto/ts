---
"@agentproto/runtime": minor
---

A person can give a reason with a refusal on the three decision routes (`POST /approvals/:id/decision` from the web page, `POST /approvals/:id/decision/:channel` from an adapter channel, and the signed approval link). The optional `reason` field is recorded in the decision, read back by `GET /approvals`, and carried to the requester in the same place as a delegate's reason. It is read on a refusal only, ignored with an approve, kept as plain text with credential-shaped spans masked, and cut to the same length as a delegate's reason. A `reason` that is not text, or is too long, never changes the outcome of the refusal.

Approval routes read a bounded body: a request body past 1 MiB is refused with 413 and decides nothing.

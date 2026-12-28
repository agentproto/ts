---
"@agentproto/runtime": minor
---

`approval_cancel` withdraws a pending request a LATER session of the same attested operator asked for, under the rule `approval_consume` already applied: the daemon wrote the request with an `operationId` (every `approval_request` and `POST /approvals` request now has one) and proved the same launch operator for the requesting session and for the caller. The record names who withdrew it (`cancelledBySession`, with `cancelledBySuccessor: true` when it was not the requester itself), the audit entry marks `viaSuccessor`, and the notice names that session. Nothing else widens: another operator, a session launched without a proved operator, an operator that was only claimed, the shared `claude-desktop` name and an app's device key are still refused `not_requester`, a record carrying no `operationId` is never widened, and cancelling still authorises nothing.

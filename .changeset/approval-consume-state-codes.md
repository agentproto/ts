---
"@agentproto/runtime": major
"@agentproto/skill-pack-agentproto": patch
---

`approval_consume` and its HTTP counterpart return `approval_pending`,
`approval_denied`, or `approval_cancelled` for pending, denied, or cancelled
requests, respectively. Callers that previously handled these states through
`approval_not_approved` must handle the new codes. Exhaustive TypeScript
handlers for `ApprovalErrorCode` must cover all three new members.
`approval_not_approved` still applies to an approved request whose answer was
marked `not_applied` and to the sudo human-decision check.

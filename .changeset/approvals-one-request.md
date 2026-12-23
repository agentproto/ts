---
"@agentproto/runtime": minor
---

An approval request now follows one call: the daemon creates an `operationId` at the entry of the call and writes it on the request, and a repeat of the call finds the request it already has.

New in the approvals engine (`request-intake/`), used by callers that pass the new daemon-only `intake`:

- **Repeat**: the same requester, target and `payloadHash` find the open request or the approval not yet consumed, and open nothing; a different content, or a subject not recorded, opens a new one. A requester is a session id or the operator the daemon attested at launch, never a label. The shared `claude-desktop` name and the operator principal never find a request. An ordinary request never finds a voluntary, personal or exception one. The table is read from disk at boot, so the repeat survives a restart.
- **Refused content**: a real no (not an expiry, a cancellation or an undelivered one) refuses the same requester group, target and content under a new `operationId` and after a restart (`refused_content`, naming the refused request). Every Desktop conversation is one group for a refusal (the strict reading), and none can reopen another's. The owner reopens it (`engine.reopen`, audit `approval.reopened`), or the agent brings a new reason (`reopens` and `reopenReason`) in a request sent to whoever said no; a yes lifts the refusal for that content.
- **Exception**: a request with `reason: exception`, one use bound to the agent, the target and the content; `exception: none` is refused (`exception_closed`). `consume` takes an optional binding of the target and subjects of the consuming call (`target_mismatch`, `subject_not_covered`).
- **Subjects** are computed by the daemon and written at the opening; a caller never supplies them.
- **Personal**: an agent may ask `personal: true`, never waive it. A delegate, and any decider that is not the owner, are refused `personal_only`. With one human the owner is that human; with several humans and no way to tell the owner, the request is refused at the opening (`owner_unknown`).
- The record is written to disk before the caller gets it or its consumption, so a failed write leaves nothing in memory.

Visible changes, with no `intake` caller other than the two entries below: `approval_request` and `POST /approvals` write an `operationId` (an approved record now reads `granted` instead of `unknown`); `approval_request` returns the same request for a repeat from the same session (`reused: true`) and `refused_content` after a no on the same content; both refuse `operationId`, `subjects`, `voluntary`, `policyRuleId`, `policyRuleIds`, `control` and `reason` (`field_not_allowed`) instead of dropping them, and `approval_request` refuses `personal: false`. A session of the same attested operator as an approval's requester may now consume an approval written with an `operationId`. Every other call site is unchanged.

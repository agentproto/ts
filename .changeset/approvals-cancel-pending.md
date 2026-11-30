---
"@agentproto/runtime": minor
"@agentproto/reach": minor
"@agentproto/reach-telegram": patch
---

Approvals: new transition `pending -> cancelled` (AIP-7 reach amendment). The producer of a request cancels its own pending request, optionally naming the replacement with `supersedeBy`, through `engine.cancel`, the `approval_cancel` MCP tool and `POST /approvals/:id/cancel`. A cancel is never a signature and never consumable (`approval_consume` answers `approval_not_approved`); it appends an `approval.cancelled` audit event and emits the event of the same name, and a request that is not pending is refused with `approval_not_pending`. The REACH router closes announced cards with the new outcome `cancelled` (`ReachCloseOutcome`), and the Telegram bridge shows the card as cancelled. Older records read unchanged.

---
"@agentproto/runtime": minor
---

Only the owner answers an approval or a permission request.

**Behaviour change.** When `defaults.identity.anonymousOperator` is absent, the
acts `approval_card_decision` and `permission_answer` now take the operator's
proof or a paired device's.

- `permission_answer` covers `permissions_respond`, `POST /permissions/:id`,
  `workflow_escalation_resolve`, `POST /workflows/:id/escalation/resolve` and the
  answer to an MCP 2026-07-28 form (including `tasks/update`).
- `approval_card_decision` covers the approval cards, `approval_cancel`, the
  `web_click` route and `POST /approvals/:id/cancel`.
- An agent session is refused on these unless it supervises the request's
  session through its delegation (`/mcp/orchestrator`), or cancels a request of
  its own with `approval_cancel`. On `/mcp`, a session that presents its token
  is treated as that session.
- An app opened from a Telegram link answers, for its own session or approval,
  when the account is in `approvals.humanTelegramIds` and was verified by the
  approval bot or a bot of `approvals.linkAnswerBots`. A link opened before this
  version must be opened again.
- The daemon says so at start when an explicit setting leaves answering open.
- This stops a caller that proves nothing, not a program running under the same
  system account.
- Unaffected: a Telegram tap, a paired device, the approval cards in Claude
  Desktop (the MCP bridge) and the `agentproto` CLI on the daemon's machine.
- The refusal says why and where to answer. An explicit `anonymousOperator`
  value is respected as before.
- The VS Code extension now proves itself when it answers a permission request;
  update it with the daemon.

---
"@agentproto/runtime": minor
---

Only the owner answers an approval or a permission request.

**Behaviour change.** When `defaults.identity.anonymousOperator` is absent, the
acts `approval_card_decision` and `permission_answer` are now refused to a local
call without operator proof. Before, a program that did not name itself could
list the pending requests, take the card ticket and say yes, and an invented
`Origin` header was enough on `POST /permissions/:id`.

- Also covered by `permission_answer`: `workflow_escalation_resolve`,
  `POST /workflows/:id/escalation/resolve`, and the answer to an MCP 2026-07-28
  form (including `tasks/update`). The form follows the same delegation rule as
  `permissions_respond`: an agent session no longer answers through it.
- An app opened from a Telegram link answers a permission request of its own
  session when the verified account is in `approvals.humanTelegramIds`. A link
  opened before this version must be opened again.
- The daemon says so at start when an explicit setting leaves answering open.
- This stops a caller that proves nothing, not a program running under the same
  system account.
- Unaffected: a Telegram tap, a paired device, the approval cards in Claude
  Desktop (the MCP bridge) and the `agentproto` CLI on the daemon's machine.
- Now refused: any other local program or page, a CLI pointed at a daemon on
  another machine, and, on `POST /permissions/:id` and
  `POST /approvals/:id/decision`, any agent session. A supervising session still
  answers its child with the `permissions_respond` tool.
- Also covered by `approval_card_decision`: cancelling an approval over HTTP or
  with `approval_cancel`, and the `web_click` route.
- An MCP client that connects without the bridge (plain HTTP on `/mcp`, or the
  bridge entry that names a caller session) can no longer call
  `permissions_respond`.
- The refusal says why and where to answer.
- An explicit `anonymousOperator` value is respected as before.
- The VS Code extension now proves itself when it answers a permission request;
  update it with the daemon.

An app opened by a Telegram link answers through the approval bot only; list any other bot you open apps with in `approvals.linkAnswerBots`.

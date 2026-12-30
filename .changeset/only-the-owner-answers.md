---
"@agentproto/runtime": minor
---

Only the owner answers an approval or a permission request.

**Behaviour change.** When `defaults.identity.anonymousOperator` is absent, the
acts `approval_card_decision` and `permission_answer` are now refused to a local
call without operator proof. Before, a program that did not name itself could
list the pending requests, take the card ticket and say yes, and an invented
`Origin` header was enough on `POST /permissions/:id`.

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

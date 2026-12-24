---
"@agentproto/runtime": minor
---

`permissions_respond` now reads what an answer does from the option that is sent, not from `decision`: `{ decision: "deny", optionId: <an option that allows> }` is refused as `invalid_input`, a delegate that is not a named responder can no longer approve a reserved prompt that way, and the audit and the result record the real effect. A delegate grants a prompt a rule reserved once only; "always" is refused with `once_only`, since the harness would stop asking and the rule would not be read again.

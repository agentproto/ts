---
"@agentproto/runtime": minor
---

New read-only `GET /approvals/inbox`: one list of what waits for a person, made of the approvals and the harness's held prompts and questions. Each item says why it is there, its state, when it was opened and the route that already answers it; a held prompt whose request the daemon opened is shown once, as that request, and when the link is not known both are shown. A decided request says who decided it (`owner`, `delegate` or `unknown`), computed in one place. The list is oldest first with the existing `GET /approvals` filters for finished requests, a `limit` and a `cursor`, and says it keeps a history for approvals only. A held prompt's input, text and options are masked like a card. A call carrying an app call token, and a signed approval link, are refused.

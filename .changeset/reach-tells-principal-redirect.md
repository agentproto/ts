---
"@agentproto/runtime": minor
---

`reach_send` can hand a session's tell to a declared principal agent. Set `reach.tells.principal` to a session id or `label:<operatorLabel>`: a tell from any other session is then delivered to that session as a message (status `redirected`) and nothing is sent to the owner directly; the principal decides what the owner reads. If it cannot be reached, the caller gets `reach_redirect_failed` with the reason, and no tell is lost silently. Tells from the principal itself or from the host still take the owner route. Unset (default): behaviour is unchanged.

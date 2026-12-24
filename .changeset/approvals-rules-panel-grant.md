---
"@agentproto/runtime": minor
"@agentproto/apps": patch
---

The rules are read by the operator only, and the approvals panel can now be handed that read for a short time. `POST /approvals/rules/grant` gives a one-time code (valid 60 seconds) against the operator's own proof, and to nothing else: not a session, an app call, a paired device, a link, a claimed or anonymous call, and not a request that carries an `Origin`. On the panel's own host, `GET /approvals/rules` and `GET /approvals/rules/preview` now pass the edge as reads the panel declares; they answer 403 unless the request carries a grant. The first read of the rules presents the code (`x-approvals-code`) and gets back a token (`x-approvals-grant`) valid 15 minutes; the code is then spent, and two presentations at once cannot both succeed. The token opens those two reads on that host and nothing else, is never part of an address, and changes nothing when presented anywhere else. Both are kept hashed in the daemon's memory only, compared in constant time, capped, never logged, and lost at a restart. Answers made with a grant carry `cache-control: no-store`. The operator's proof on the usual host reads the rules as before.

The approvals panel's note that more entries exist than were read now has its own documented constant; its behavior is unchanged.

---
"@agentproto/runtime": minor
---

An approval request now carries what it is, where it comes from and who can stop it, all computed by the daemon when it opens.

`category` (with `categoryVerified` and, when a more trusted step overrode a declared value, `categoryDeclared`), `source` (`{ type, id, verified }`), `control`, `reason`, `voluntary` and `target` are written at open, in a fixed order of trust: the target's declaration, what the daemon knows, the installed app's manifest table, a value sent over HTTP (accepted only if the app's manifest declares it, never verified), the target's space, then the legacy `kind` table. An `appId` sent over HTTP gives an unverified origin. Every internal site now writes `target`. `POST /approvals` accepts a well-formed `target` (not in the `harness:` and `workflow:` spaces, and an `app:` target must name the sending app) and a declared `category`; `approval_request` refuses `category` and `source`. `GET /approvals` filters by origin, category, target space, session, identity (a launch operator, or `unidentified`) and derived state, and each record carries a derived `view`. The state (`pending`, `granted`, `delivered`, `resumed`, `transmitted`, `not_applied`, `consumed`, `denied`, `expired`, `cancelled`, `unknown`) is derived on read, never stored. Records written before this are read through the same derivation and never rewritten; an older Bureau card shows the Bureau origin.

Target spaces now come from one table in `permissions/target-id.ts` (prefix, shape, default category, origin type): a new space is one row. A record whose space, category or origin type this reader does not know stays listed, as `other` and unverified.

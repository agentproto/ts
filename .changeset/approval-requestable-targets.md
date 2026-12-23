---
"@agentproto/runtime": minor
---

`approval_request` now accepts a `target`. The daemon keeps a list of requestable targets, today only `action:pull-request:merge` with the payload `{ repo: "owner/name", number, headSha }` (40 hex). An unknown target or a payload outside the schema is refused; `kind`, `title` and `preview` are built by the daemon, `reach: false` is ignored and `expiresAt` is capped at 2 hours. The approver is read from the operator's `tools.modes` pin on the exact target: a missing, `auto` or `bypass` pin leaves the request to a human and never approves it. `POST /approvals` still ignores `target` and `approver`.

`approval_decide_delegated` now requires the caller to be proven by its own session token (`credentialSessionId` equal to the caller session), and refuses a decision on a request opened by the same session or by a session of the same launch operator, so a relayed successor cannot approve its predecessor's request. Refusals for a missing proof are counted under `delegatedDecideRefused` on `GET /identity`. A request is no longer delivered to its own origin session or origin operator.

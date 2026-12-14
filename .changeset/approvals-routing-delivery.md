---
"@agentproto/runtime": minor
---

The REACH router now delivers approvals through `approvals.routing`: a line announces on its channels, in line order, until one acknowledges, and the legacy single-channel walk (`telegramApprovalCards` card posting, the whole-route fallback) only applies when no line answers. A line that resolved to no channel keeps the approval on the session chat surface only; a channel that never acknowledges emits `reach:undelivered` and the request stays `pending`, and an `onUndelivered: "deny"` line refuses it once no channel has acknowledged past the delivery floor (60 s, decision channel `undelivered`).

The request's `approver` now steers the delivery: `human` announces on the line's channels; `agent` never announces over a channel — the ask is delivered, as a daemon message in the inbox, to the live sessions whose launch operator holds an `approval:decide` grant over the request's target (the same check `decideByDelegate` applies, re-read per delivery); `any` does both, the first decision wins and an announced card closes on it. Nothing falls back to a more permissive mode: an `agent` approval with no reachable delegate stays pending until it expires. `approvals.permissionTelegramTools` (harness permissions) is untouched.

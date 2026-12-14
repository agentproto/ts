---
"@agentproto/runtime": minor
---

Add `approvals.routing`, a per-target, per-principal delivery setting for approvals: one block per principal (the daemon reads `owner` today), keyed by a target id (`app:<appId>/<toolId>`, `action:<id>`, a trailing-`*` prefix) or the reserved `default`, each line carrying `channels` (ids of `reach.routes.owner[]` entries), `urgency`, `ttlMs` and `onUndelivered` (`wait` by default, or `deny`).

The channel resolves per call, independently of the execution mode and over the same ladder: the exact tool line, the declared action's line, the longest matching prefix, the app's default, the owner's global `default`, then nothing, which keeps the approval on the session chat surface only (never without a control). Loading refuses `channels` on a target pinned `bypass`, warns for a channel absent from the route and falls that line back to the session chat surface, and converts the legacy `approvals.telegramApprovalCards` setting into an equivalent line on the route's Telegram entry ids, with a warning. An `auto` line keeps its channels because an `auto` call can still ask through the action gate; `approvals.permissionTelegramTools` is a harness-permissions setting and is not converted here. The key is read from `config.json` and is not `config_set`-writable; nothing is delivered differently yet.

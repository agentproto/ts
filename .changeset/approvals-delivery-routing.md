---
"@agentproto/runtime": minor
---

Add `approvals.routing`, a per-target, per-principal delivery setting for approvals: one block per principal (only `owner` is read), keyed by a target id (`app:<appId>/<toolId>`, `action:<id>`, a trailing-`*` prefix) or the reserved `default`, each line carrying `channels` (ids of `reach.routes.owner[]` entries), `urgency`, `ttlMs` and `onUndelivered` (`wait` by default, or `deny`).

The channel resolves per call, independently of the execution mode and over the same ladder: the exact tool line, the declared action's line, the longest matching prefix, the app's default, the owner's global `default`, then nothing, which keeps the approval on the session chat surface only (never without a control). Loading refuses `channels` on a target pinned `auto` or `bypass`, warns for a channel absent from the route and falls that line back to the session chat surface, and converts the legacy `approvals.permissionTelegramTools` and `approvals.telegramApprovalCards` settings into equivalent lines with a warning. The key is read from `config.json` and is not `config_set`-writable; nothing is delivered differently yet.

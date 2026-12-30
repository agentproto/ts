---
name: ap-transmit
description: Send messages out and receive replies into agentproto sessions — transmit_message with contact binding, inbound_watcher_start to poll sources and spawn/route agents per inbound contact, inbound endpoints for POST /inbound/<slug> webhooks, and Telegram bot wiring. Trigger when asked to send outbound messages, wire a webhook, poll a chat source, or set up a Telegram bot.
---

# ap-transmit

## When to use

- You must push a message OUT (agentpush, Telegram, WhatsApp, Slack, generic webhook) and route the contact's future replies back into a live session.
- You want a poller that turns inbound messages into agent sessions automatically.
- A provider needs a signature-verified webhook endpoint (`POST /inbound/<slug>`).

## transmit_message: send + bind

```json
{
  "tool": "transmit_message",
  "args": {
    "provider": "agentpush",
    "alias": "agentpush",
    "source": "+15550100",
    "contact_ref": "+15550101",
    "sessionId": "sess_abc123",
    "text": "Deploy finished, see the report.",
    "bind": true
  }
}
```

`alias` is the imported MCP alias (agentpush) or the bot alias (telegram). `source` is the channel or phone the message goes out from. `contact_ref` is the recipient (agentpush sender id) or chat id (telegram). `sessionId` is the session replies route into. `bind` defaults to true: upsert contact_ref to sessionId after the send.

**Always pass `sessionId`.** With binding (default), future inbound from that contact lands in the SAME session instead of spawning a fresh orphan agent. Attachments (photo/document/video/audio) take local absolute paths.

## inbound_watcher_start: poll a source for new messages

```json
{
  "tool": "inbound_watcher_start",
  "args": {
    "alias": "agentpush",
    "source": "+15550100",
    "harness": "claude-code",
    "promptTemplate": "New message from {{contact_ref}} ({{count}}): {{messages_json}}\nReply with dispatch_request.",
    "mode": "route-or-spawn",
    "pollIntervalMs": 5000
  }
}
```

`alias` is the imported MCP to poll through; `harness` is what spawns when a message arrives. It returns `{ "watcherId": "..." }`: stop with `inbound_watcher_stop`, inspect with `inbound_watcher_list`.

Modes: `spawn` (always fresh agent — the default), `route` (bound contacts only, skips unbound), `route-or-spawn` (hybrid). Watcher cursors survive daemon restarts only if the watcher was stopped cleanly — after any restart, check `inbound_watcher_list` before starting a duplicate.

## inbound_endpoint_create: provider-agnostic webhooks

```json
{
  "tool": "inbound_endpoint_create",
  "args": {
    "slug": "stripe-events",
    "provider": "generic",
    "alias": "agentpush",
    "mode": "route-or-spawn"
  }
}
```

`slug` makes the endpoint `POST https://<daemon>/inbound/stripe-events`. `provider` is one of agentpush, telegram, whatsapp, slack, generic, native. `alias` routes the normalized payload into that MCP. Omit `secret` to auto-generate one; it is never echoed back.

```json
{ "tool": "inbound_endpoint_list", "args": {} }
```

Lists endpoints, never secrets.

```json
{ "tool": "inbound_endpoint_delete", "args": { "slug": "stripe-events" } }
```

POSTs are normalized from the provider's dialect and signature-verified when a secret is configured.

## Telegram bots

Never wire the bot that answers approvals (`approvals.permissionTelegramAlias`, `default` when none is named, and `approvals.linkAnswerBots`): its token, inbound entry and webhook take the owner's proof, so an agent session is refused. Ask the owner, and use your own bot under another alias.

```json
{
  "tool": "telegram_bot_token_set",
  "args": {
    "token": "123:ABC...",
    "alias": "support"
  }
}
```

Stored 0600, never returned.

```json
{
  "tool": "telegram_bot_token_status",
  "args": {
    "alias": "support"
  }
}
```

Fingerprint + last4 only.

```json
{
  "tool": "telegram_bot_set_webhook",
  "args": {
    "alias": "support",
    "url": "https://example.com/tg"
  }
}
```

## Gotchas

- No `sessionId` on `transmit_message` ⇒ the contact's replies spawn **orphan agents** nobody supervises. Always bind, or set `bind: false` deliberately.
- Watcher cursor position is preserved across a clean stop and restored by a later watcher; a hard restart loses the in-memory position — re-check `inbound_watcher_list` and re-create with the same alias if gone.
- `inbound_endpoint_create` secrets are never echoed back — auto-generated ones are shown once at creation, same discipline as tunnel bearer tokens.
- Webhook URLs must be publicly reachable — pair with a tunnel (ap-tunnels) for local daemons; `telegram_bot_set_webhook` requires HTTPS.
- Prompt templates interpolate `{{source}}`, `{{contact_ref}}`, `{{messages_json}}`, `{{count}}` — missing braces silently pass through as literal text.

## Pointers

- agentproto — daemon overview; the ingress/egress surface.
- ap-tunnels — public HTTPS URL a webhook endpoint needs.
- ap-spawn-agent — what watcher mode `spawn` does per message.
- ap-lifecycle — routing unbound contacts safely; session revival for dead bind targets.

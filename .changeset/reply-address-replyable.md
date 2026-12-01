---
"@agentproto/runtime": patch
---

Messaging: a reply addressed to the reply address a received message declared (`reply-address` / `declared-sender`, e.g. `cc:<id>` from the shared Claude Desktop identity) is now admitted under the `messaging.reply` rule — previously the daemon advertised that address in the message header and then refused it with `forbidden_recipient`, because the declared external row has no tree edge, owner or workspace. `message_reply` now routes to the declared address when it names a live recipient, falling back to the attested sender. The reply keeps the reply-rule guardrails: labelled unverified, capped at steer (never interrupt), and an explicit `session:message` deny still wins.

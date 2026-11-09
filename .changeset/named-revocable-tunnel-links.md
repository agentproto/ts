---
"@agentproto/runtime": minor
"@agentproto/cli": minor
"@agentproto/skill-pack-agentproto": patch
---

A private tunnel can now carry several named links, each with its own expiry, and cut them one at a time. New `tunnel_link` MCP tool (`action: create | list | revoke`), `POST/GET /tunnels/:id/links` and `DELETE /tunnels/:id/links/:link` daemon routes, and `agentproto tunnel link create | list | revoke`. A link is an opaque random token (256 bits) compared in constant time against a stored hash: it carries no session or Telegram identity and adds no restriction, the token is shown once at creation and never listed or logged, and links live in memory like the tunnel's default link (they die with the guard on a daemon restart, at most 100 tracked per tunnel). The tunnel's default link keeps working unchanged and `tunnel_revoke` still invalidates every link at once. The guard's default token is now the same random `<id>.<secret>` shape instead of a single HMAC.

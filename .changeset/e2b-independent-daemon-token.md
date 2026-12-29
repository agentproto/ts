---
"@agentproto/sandbox-e2b": patch
---

The daemon auth token of a new E2B box is now always a fresh random secret, independent of the box's traffic-access token (it used to reuse that token when no daemon token was stored). `network.allowPublicTraffic` is now forwarded when a box is created (omitted keeps E2B's default), and when a box's public traffic is closed the `e2b-traffic-access-token` header is sent on the provider's own calls and returned in `authHeaders`. Boxes created earlier keep working: their stored token is read back, verified and reused unchanged.

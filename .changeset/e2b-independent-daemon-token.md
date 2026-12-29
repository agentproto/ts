---
"@agentproto/sandbox-e2b": patch
"@agentproto/runtime": patch
"@agentproto/session-presets": patch
---

The daemon auth token of a new E2B box is now always a fresh random secret, independent of the box's traffic-access token. `network.allowPublicTraffic` is forwarded when a box is created (omitted keeps E2B's default). When a box's public traffic is closed, the `e2b-traffic-access-token` header is sent on the provider's own calls, on the runtime's box and served-app probes, and returned in `authHeaders` (also for a resumed box with no stored daemon token). Requests that carry these credentials no longer follow redirects. A box created earlier keeps working: its stored token is read back, verified and reused; if the daemon is restarted anyway and that token equals the traffic token, it is replaced by a fresh one, and a plain resume logs a notice without the value.

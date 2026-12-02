---
"@agentproto/runtime": patch
---

Sandbox placement: a turn interrupted through `agent_interrupt` now ends with reason `cancelled` on the host. The sandbox session proxy relays the box's own turn-end reason on the long-poll fallback (it used to flatten every settle to `completed`) and reports `cancelled` when the box records `completed` for a turn the proxy itself interrupted.

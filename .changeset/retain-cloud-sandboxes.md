---
"@agentproto/cli": minor
"@agentproto/runtime": minor
"@agentproto/sandbox": minor
"@agentproto/sandbox-e2b": minor
---

Keep provider-paused sandboxes when their daemons become unreachable. The
watchdog checks provider state before probing the box daemon or releasing it, so a paused box is neither woken by health probes (traffic-triggered resume) nor treated as dead.

Add durable retention for E2B sandboxes with `sandbox.config.retain: true`.
Retained boxes pause during session teardown and garbage collection and have
no paused expiry. Use `agentproto sandbox protect <sandboxId>` to protect
an existing box and check whether provider-side expiry could be removed.

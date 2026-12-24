---
"@agentproto/driver": minor
"@agentproto/driver-cli": patch
"@agentproto/runtime": patch
---

The variables the host sets for one call of an app tool (the call token, the calling session, the approval receipt) are now reserved: a tool or a service gets them only from the host for that call, never from the daemon's own environment. Without a value set for the call, the variable is absent. `@agentproto/driver` exports the list as `RESERVED_HOST_ENV`.

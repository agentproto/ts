---
"@agentproto/driver": minor
"@agentproto/driver-cli": patch
"@agentproto/app": patch
"@agentproto/runtime": minor
---

The variables the host sets for one call of an app tool (the call token, the calling session, the approval receipt, and the calling app with its proof) are reserved: a tool, a workflow tool step or an app service gets them only from the host, for that call. A value held by the daemon's own environment, by the secret store, by a secret declared under `requires.secrets` or `auth.state.env`, or by `sandbox.env.set` never reaches them; a reserved name declared as a required secret of a tool is an error that names it and shows no value. `@agentproto/driver` exports the list as `RESERVED_HOST_ENV`. When no app called, `AGENTPROTO_CALLER_APP_ID` and `AGENTPROTO_CALLER_APP_PROVED` are now absent for the provider's tools, and no longer empty.

---
"@agentproto/runtime": patch
"@agentproto/app-client": patch
"@agentproto/app": patch
"@agentproto/apps": patch
"@agentproto/cli": patch
---

Internal reorganisation: the app modules of the runtime source move into an `apps/` folder and the deep imports that pointed at them are updated. No behaviour or public export change.

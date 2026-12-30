---
"@agentproto/runtime": patch
"@agentproto/apps": patch
"@agentproto/skill-pack-agentproto": patch
---

Require operator proof or an already paired device to confirm a pending daemon pairing by default. The Config page shows how to confirm from the daemon's terminal or a paired device. If you wrote your own `defaults.identity.anonymousOperator.refuse` list, it replaces the default one: add `device_pairing` to it to get this check. A list that already names `host_exec_and_auth` or `unclassified` includes it on its own.

---
"@agentproto/runtime": patch
"@agentproto/apps": patch
"@agentproto/skill-pack-agentproto": patch
---

Require operator proof or an already paired device to confirm a pending daemon pairing by default. The Config page shows how to confirm from the daemon's terminal or a paired device. Add `device_pairing` to an explicit `defaults.identity.anonymousOperator.refuse` list to keep this check enabled.

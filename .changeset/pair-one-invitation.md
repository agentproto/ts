---
"@agentproto/cli": patch
---

`agentproto pair exec` now also resolves hosts registered with `devices add`, so one `pair offer --host` offer serves both. `agentproto pair revoke` run on the accepting machine now removes that machine's half of the pairing when the local daemon doesn't own it, and says what to run on the offering machine.

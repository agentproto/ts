---
"@agentproto/adapter-opencode": patch
"@agentproto/apps": patch
"@agentproto/cli": patch
"@agentproto/runtime": patch
"@agentproto/usage-presets": patch
---

Widen `check-private-names` to guard operator access-profile names and private
app names, and neutralize the examples, tests and shipped defaults that leaked
them. The guard's exception list now also accepts dated entries with a reason,
for a real functional datum that cannot be renamed.

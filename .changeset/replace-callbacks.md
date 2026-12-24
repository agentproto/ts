---
"@agentproto/cli": patch
"@agentproto/harness": patch
---

Values inserted into a setup persist command and into an adapter's spawn arguments and environment are kept as they are, whatever characters they hold.

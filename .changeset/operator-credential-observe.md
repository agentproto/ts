---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Add an operator credential and count reserved acts by caller proof. The daemon creates a secret file under the agentproto home (mode 0600), keeps only its hash, and recognises it in a dedicated header on `/mcp` (direct loopback only). The CLI and `mcp-bridge` present it, reading the file at call time and never from inside a daemon-launched session. `agentproto operator-credential status|rotate` manages it without ever printing the value. `GET /identity` now reports, per reserved act, how many calls would have been refused by caller proof. No call is refused or changed.

---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Add an operator credential and count reserved acts by caller proof. The daemon creates a secret file under the agentproto home when it starts with persistence (mode 0600, written atomically), keeps only its hash, and recognises a per-request proof in a dedicated header on `/mcp` and on HTTP routes (direct loopback only). The CLI and `mcp-bridge` send that proof, bound to the request, read from the file at call time and never from inside a daemon-launched session; the secret itself is never sent. `agentproto operator-credential status|rotate` manages the file without ever printing the value. `GET /identity` now reports, per reserved act (MCP tools and HTTP routes), how many calls would have been refused by caller proof, with claims counted by class. No call is refused or changed.

---
"@agentproto/runtime": patch
"@agentproto/sentinel": patch
"@agentproto/transcript-fixtures": patch
---

A turn or message received over HTTP or MCP is attributed to the human only on a proven request: an operator or paired-device proof, or a session link obtained with the owner key. A session token attests the sending session; anything else is shown as unknown origin (new `unknown` relation and prompt source), and does not count as the operator where an operator is required. A message from a human established by device or account says so in `from.via`. `POST /sessions/:id/messages` applies the session ACL to a token-proven sender.

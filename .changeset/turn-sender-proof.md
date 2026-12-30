---
"@agentproto/runtime": patch
---

A turn or message received over HTTP or MCP is attributed to the human only on a proven request (operator or paired-device proof). A session token attests the sending session; anything else is shown as unknown origin (new `unknown` relation and prompt source). `POST /sessions/:id/messages` applies the session ACL to a token-proven sender. An agent manifest's bare `agentproto/<name>` tool entry now admits `<name>`, so those sessions get tools such as `message_parent` again.

---
"@agentproto/runtime": patch
---

An agent manifest's bare `agentproto/<name>` tool entry now admits the daemon tool `<name>`. Before, a list written that way admitted no daemon tool, so the session had no `message_parent` or `message_send`.

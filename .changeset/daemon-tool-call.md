---
"@agentproto/runtime": minor
"@agentproto/adapter-mastracode": minor
---

A session whose daemon tools are hidden behind `tool_search` now also gets `tool_call`, which calls a hidden tool by name. It serves clients that refuse to send a tool name they were not listed. The call is handled as a direct call to that tool: deny lists, approvals and argument validation apply unchanged. Mastra Code uses it, so an executor session no longer loads the schema of every daemon tool on each turn.

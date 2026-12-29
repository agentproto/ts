---
"@agentproto/runtime": patch
---

A gateway created with `persist: false` now removes, on `stop()`, the throwaway temp directories it created for its approvals, follow-ups, reach, reach-connect, MRTR and MCP task stores. Only the paths it created itself are removed; before, each test gateway left them behind in the OS temp dir.

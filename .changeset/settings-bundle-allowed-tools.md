---
"@agentproto/cli": patch
---

`agentproto settings export` / `import` now carry an imported MCP server's `allowTools` (an empty list included). Importing a bundle written by an older version adds its imports as before and warns that their allowed tools are unknown.

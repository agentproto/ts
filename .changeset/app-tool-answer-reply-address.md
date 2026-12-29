---
"@agentproto/app-client": patch
"@agentproto/cli": patch
"create-agentproto-app": patch
---

An app page now gets the daemon tool's real answer: `callTool` opens the second MCP envelope the daemon's app tool route puts around it, so the dashboard finds the session it started. The generated react-ts dashboard shows the agent's answer alone (not the raw log or the priming prompt), its next-steps text no longer tells you to start the daemon (the installer already did), and `agentproto app install` prints the app's address.

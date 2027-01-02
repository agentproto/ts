---
"@agentproto/runtime": minor
"@agentproto/reach-telegram": minor
---

Add `POST /mcps/imports/propose`, off unless `approvals.mcpImportProposals` is true: the operator or a daemon session proposes an MCP import (names of variables and headers only, never a value), and the single declared owner gets a personal Telegram card showing the whole canonical content with its SHA-256. Nothing is saved, started or contacted, and approving the card does not add the server yet.

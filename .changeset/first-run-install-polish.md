---
"@agentproto/cli": minor
"create-agentproto-app": patch
---

`agentproto install codex` no longer prints a misleading version-check warning when the OpenAI Codex CLI is missing and about to be installed. `agentproto app install` now prints a short summary with the installed app version, data directory and open address; pass `--json` for the full install record. The React app template now renders agent start errors as readable alerts instead of raw JSON.

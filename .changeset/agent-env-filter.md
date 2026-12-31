---
"@agentproto/harness": minor
"@agentproto/cli": minor
---

An agent started by the daemon no longer inherits every secret-looking variable of the daemon's environment: it keeps the ordinary variables and the key of its own model route, and what a session needs on top is declared (`agent_start` secrets, project settings). The filter has three modes, `on`, `observe` (logs the names it would remove, removes nothing) and `off`, set with `AGENTPROTO_AGENT_ENV_FILTER` or `~/.agentproto/agent-env-filter.json`; a fresh install starts in `on`, an install that already ran sessions in `observe`. Only names are ever logged. `agentproto doctor` reports how many unneeded keys the environment would carry to an agent.

---
"@agentproto/cli": patch
"@agentproto/harness": patch
---

Doctor now falls back to the shell's `AGENTPROTO_AGENT_ENV_FILTER` value when a daemon reports agent env status without a `forced` field, so the suggested fix still points at the right place for older daemons. `applyAgentEnvFilter` also documents that filter mode resolution follows `processEnv`, not the ambient record being filtered.

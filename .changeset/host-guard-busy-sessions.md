---
"@agentproto/cli": patch
"@agentproto/runtime": patch
---

Host guard: the busy-session count no longer makes the host CRIT on its own. A high number of sessions mid-turn now caps at WARN and only contributes to CRIT together with a real resource signal (load per core at the critical limit, or the combined memory-pressure check). This prevents idle-session reaping and workflow-start blocks when the host has free memory and normal load but many sessions are waiting on a remote model. Host health thresholds can also be configured in `~/.agentproto/config.json` under `hostGuard.health` (validated; precedence: command flag > config > default), and the CRIT marker / workflow refusal message keeps the real blocking reasons.

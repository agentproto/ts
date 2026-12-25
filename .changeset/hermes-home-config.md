---
"@agentproto/auth": minor
"@agentproto/runtime": patch
---

Discovering, importing and reading an API key from the Hermes config now looks where Hermes keeps it: `$HERMES_HOME/config.yaml` when that variable is set, and `AppData/Local/hermes/config.yaml` on Windows. Before, only `~/.hermes/config.yaml` was read. `@agentproto/auth` exports `hermesHomeDir`.

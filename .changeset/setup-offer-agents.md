---
"@agentproto/cli": minor
---

`agentproto setup` now offers the catalog's agents on a machine that has none, instead of only pointing at an install command. Nothing is selected in advance, on Windows either: an agent is installed only if you pick it, and `--yes` installs none. `agentproto doctor` names OpenCode, which has free models and needs no account, next to Claude Code.

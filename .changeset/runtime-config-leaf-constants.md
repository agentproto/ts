---
"@agentproto/runtime": patch
---

Config env names and defaults now live in leaf files under `config-constants/`, so the config modules no longer import the domain modules that load config. The domain modules re-export the same names; no public export changes.

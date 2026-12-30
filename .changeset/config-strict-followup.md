---
"@agentproto/runtime": patch
"@agentproto/cli": patch
---

The phone connection setting writer reads `config.json` with the shared strict loader (`loadConfigStrictWithRaw`), `approval_rules_propose` no longer repeats the parser's message when the configuration is unreadable, and `settings import` re-reads the configuration right before writing its keys.

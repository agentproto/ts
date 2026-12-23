---
"@agentproto/adapter-hermes": patch
---

A Hermes session keeps `terminal.cwd: .` from the operator's config. The session's own copy turned the lone dot into `.nan`, so Hermes warned on every start that the directory does not exist.

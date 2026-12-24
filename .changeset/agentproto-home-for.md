---
"@agentproto/runtime": minor
"@agentproto/cli": patch
---

`agentproto-home` also exports `agentprotoHomeFor(env, home)`, the same decision as `agentprotoHome()` for an environment and a home that are given. The CLI uses it to name the daemon's own entry in its help, so a blank `AGENTPROTO_HOME` counts as not set there too, as it does everywhere else.

---
"@agentproto/runtime": patch
---

`config set` / `config unset` no longer loosen a `config.json` that is stricter than 0600 (for example 0400): its mode is kept. A wider file is still tightened to 0600, and a new one is created 0600.

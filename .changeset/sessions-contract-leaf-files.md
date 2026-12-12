---
"@agentproto/runtime": patch
---

Internal refactor, no behaviour change: the sessions registry's types, constants, session id minting and pure helpers move out of `sessions.ts` into leaf files under `sessions/`, so modules that only need them no longer load the registry implementation. `sessions.ts` and the package entry still export the same names.

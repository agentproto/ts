---
"@agentproto/cli": patch
---

Internal refactor: move the `AGENTPROTO_JOIN` box-side wiring and the rendezvous dialer of `agentproto serve` into `commands/serve/join.ts`, and its env-over-config interval resolvers into `commands/serve/env-resolvers.ts`. No behavior change.

---
"@agentproto/accounts": minor
"@agentproto/runtime": patch
---

New `@agentproto/accounts`: the account engine (slots, health, model allow-list, pins, clock) behind
ports, with in-memory implementations, and the account fields `costBasis`, `plane` and `uses`. The
daemon keeps its files and `config.json` as adapters behind the ports; its behaviour is unchanged.

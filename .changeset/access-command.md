---
"@agentproto/runtime": patch
"@agentproto/cli": patch
---

Access model: `agentproto access` writes and reads the access registry at the machine (`init`, `show`, `explain`, `bind`, `deny`, `remove`, `identity`, `withdraw`, `repair`), through one locked, journalled writer exported as `@agentproto/runtime/access`. Every command that writes needs the operator's proof and a typed confirmation. Nothing reads the registry yet; `withdraw` also removes the account from `apps.ownerOpening.telegramIds`.

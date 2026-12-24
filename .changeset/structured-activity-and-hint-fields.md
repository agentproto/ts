---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Daemon texts now come with optional structured fields, so a client can word them in its own language. Every existing text and field is unchanged.

A `turn` activity (`activities_list`, `GET /activities`) carries `turn: { number, phase, sessionName }`, where `phase` is `running`, `completed`, `interrupted`, `permission` or `input`. A harness row (`adapter_list`, `harness_list`, `GET /adapters`, `GET /harnesses`) carries `hintCode` (`billing-credential-missing` or `import-failed`) beside the two computed hints, `hintCommands` (`{ apiKey, subscription }`, the two exact commands inside the billing hint, without backticks; only with `billing-credential-missing`), and `traits` (the pieces of a static catalog hint such as `multi-provider · ACP · resumable`) when the row shows that catalog hint. The catalog now builds each hint from its traits, so the two cannot drift apart.

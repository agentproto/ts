---
"@agentproto/collect": minor
"@agentproto/collect-cli": minor
---

collect-cli: add the collect binary with run, resume, export and reparse commands. collect: the api transport can be a per-connector factory, secrets resolved during a run are redacted from stored run logs and events, raw index entries record their task id, the run record keeps connector module paths, and an abort grace period bounds cleanup when a connector never settles

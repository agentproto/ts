# @agentproto/collect

## 0.1.0

### Minor Changes

- 786cfc3: add collect engine with connectors, transport fallback, resume, coverage
- 4cb2fa9: Add web connector to read articles by URL, registered in the CLI
- ee96b17: Add collect package: schemas, ids, canonical URL, text fingerprint
- f1b8167: Keep a skipped task's charge across resumes and add actor redo keys
- 15dba05: Add HTTP and API transports to the node entry
- 11df6f4: feat(collect): add MCP browser transport, CLI flags and session checks
- b47b12a: apply recipe sampling with bands, domain cap and seeded selection
- a245190: collect-cli: add the collect binary with run, resume, export and reparse commands. collect: the api transport can be a per-connector factory, secrets resolved during a run are redacted from stored run logs and events, raw index entries record their task id, the run record keeps connector module paths, and an abort grace period bounds cleanup when a connector never settles
- f5948de: add CollectStore port with memory and on-disk (node entry) stores

---
"@agentproto/model-host": minor
---

Add `@agentproto/model-host/installer` (Node only): installs a model from a manifest through an injectable `Downloader`, verifies its sha256, keeps the previous version on disk for rollback (`rollbackModel`), and registers the local server in `llm-endpoints.json` (`registerLocalEndpoint`).

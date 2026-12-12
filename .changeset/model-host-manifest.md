---
"@agentproto/model-host": minor
---

Add the model manifest: a zod schema published by a model host (alias, version in place, previous version for rollback, and per format address, sha256, size, quantization and output-contract version), plus pure helpers to choose a variant for a device (Apple Silicon prefers mlx, then gguf) and to decide an install or update.

---
"@agentproto/model-host": minor
---

Add `@agentproto/model-host/artifacts` (Node only): `ArtifactRepository`, the reference repository of model artifacts. It records (name, version, kind: adapter, merged, safetensors, gguf, mlx) as address + sha256 + size over an `ObjectStore` port, stores bytes by content (identical files kept once), keeps versions immutable (`ArtifactConflictError`), lists versions and finds the previous one for rollback, verifies stored bytes against their fingerprint (`verify`, and `open` which throws `ArtifactIntegrityError` at the end of a mismatching stream), and turns a record into a manifest variant. No bucket client is included; `createMemoryObjectStore` is the fake used by the tests.

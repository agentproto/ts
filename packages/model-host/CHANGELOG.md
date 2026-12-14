# @agentproto/model-host

## 0.4.0

### Minor Changes

- cdd4a7f: Bound how long a fallback rung may hold a wake, and rest a failed rung according to why it failed. New optional `Target.hostWaitSeconds` limits the host queue to min(hostWaitSeconds, queueTimeoutSeconds) when another rung follows (the last rung keeps the full limit); `Target.startTimeoutSeconds` limits initializing + starting, stops the machine on expiry, then the ladder advances. `wakeWithFallback` gains `queueRestSeconds` (default 300) and `capacityRestSeconds` (default 1800), both defaulting to `restSeconds` when that is given alone (a caller that passes `restSeconds` alone keeps its previous behavior; a caller that passes none now rests 300 s / 1800 s / 600 s by cause instead of 600 s for every cause); `RestBook` gains `snapshot()` / `restore()`. Image qualification compares the `@sha256:` digest alone when both images carry one, and `Target.requireDigest` refuses an image without a digest. `planPlacement` accepts an optional `availability` signal per target (`available | scarce | shortage | unknown`) and sends `shortage` rungs to the end of the ladder; `ServeDriver` gains an optional `availability()`. `planPlacement` stays pure: this package never calls `availability()`, the caller reads it and fills `PlacementContext.availability`. Likewise `hostWaitSeconds`, `startTimeoutSeconds` and `requireDigest` are consumed by `ensureReady` / `isQualified` and set by the caller's configuration.
- 1727261: Add three optional driver capabilities: `ServeDriver.listOffers()` with the `MachineOffer` type (price with explicit currency, availability, quota absent when unknown), `ServeDriver.remove()` distinct from `stop` (state `absent` after remove), and `HourlyPricing.billedPhases` with the pure `billedSeconds()` and `hourlyCostByPhaseEur()` helpers. The fake driver implements them.

## 0.3.0

### Minor Changes

- aa92d54: Add `@agentproto/model-host/artifacts` (Node only): `ArtifactRepository`, the reference repository of model artifacts. It records (name, version, kind: adapter, merged, safetensors, gguf, mlx) as address + sha256 + size over an `ObjectStore` port, stores bytes by content (identical files kept once), keeps versions immutable (`ArtifactConflictError`), lists versions and finds the previous one for rollback, verifies stored bytes against their fingerprint (`verify`, and `open` which throws `ArtifactIntegrityError` at the end of a mismatching stream), and turns a record into a manifest variant. No bucket client is included; `createMemoryObjectStore` is the fake used by the tests.
- f698c93: Add `@agentproto/model-host/installer` (Node only): installs a model from a manifest through an injectable `Downloader`, verifies its sha256, keeps the previous version on disk for rollback (`rollbackModel`), and registers the local server in `llm-endpoints.json` (`registerLocalEndpoint`).
- f614320: Add the `local` driver: a free, on-device target (`localTarget`, jurisdiction `device`) served by an engine already installed on the machine (llama-server for gguf, an MLX server) started through an injectable `Launcher`, with idle shutdown. `Jurisdiction` gains `device`, which satisfies every data-location requirement.
- d5cf7a8: Add the model manifest: a zod schema published by a model host (alias, version in place, previous version for rollback, and per format address, sha256, size, quantization and output-contract version), plus pure helpers to choose a variant for a device (Apple Silicon prefers mlx, then gguf) and to decide an install or update.
- 32b7bd6: Placement v2: `decidePlacement` picks a hot replica with room (same conversation keeps its replica), else a qualified per-token lane (with a wake-a-replica flag above the break-even throughput), else a wake on the fallback ladder with the route's wait/fail rule. Exports `breakEvenRequestsPerHour`, `requestCostEur` and a configurable request profile. `planPlacement` is unchanged.
- 3eaafc4: Add `@agentproto/model-host/launcher` (Node only): `ProcessLauncher`, a concrete `Launcher` for the `local` driver that runs an installed llama-server (gguf) or MLX server as a supervised child process, with bounded exponential-backoff restart, a journal file and group-wide stop.
- 53af9a2: Target contract: lane kind, per-token or hourly pricing with billing step and minimum (`tokenCostEur`, `hourlyCostEur`), capacity limits, accepted artifact formats; `ModelRef.format`; driver `scale(n)` (with `scaleTo` fallback to `setMinReplicas`) and optional `publish` / `unpublish` / `verify`. FakeDriver extended accordingly. Capacity fields (`limits`, `kind`) are declarative: only FakeDriver enforces `maxReplicas`.

## 0.2.0

### Minor Changes

- 41ebb97: Include the optional adapter artifact digest in placement qualification so a base model and distinct adapters cannot share a qualification accidentally.
- 1b20583: Add a WebSocket transport next to the request / response one, and an exclusive lease for targets that take one client at a time. `createWebSocketTransport` keeps the credential inside the transport (handshake header only, relative paths only, no clear-text outside loopback) and takes an injectable socket implementation. `BailGate` is a pure single-holder gate: a second caller is refused with a retry hint, and the bail is freed on release, on disconnection (client, remote, error) and after an idle timeout, in which case the session closes the socket. No new runtime dependency.

## 0.1.0

### Minor Changes

- 8b7afa7: New experimental package `@agentproto/model-host` (v0): a provider-neutral contract for hosting and serving models on rented compute. It ships the four kernel types (error code, resource reference, cost event, data class), a closed list of typed errors (capacity, quota, budget, rule, credentials, provider down, invalid request, and a non-failure `wake_in_progress`), the `ModelHostService` and `ServeDriver` interfaces, a key-free `Transport` with a placeholder-token relay transport, a lease and hold strategy, a pure placement module (hard constraints, score, reasons for every refusal), a machine-fallback module, an adapter portability check (hot, merged or impossible), and a `testing` entry point with a virtual clock and a scripted fake driver.

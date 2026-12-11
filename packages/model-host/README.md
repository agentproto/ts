# @agentproto/model-host

**Experimental v0.** A provider-neutral contract for hosting and serving models on rented compute: wake, call, release.

Concrete providers live in separate drivers; this package never names one.

## What is in it

| Module | Role |
|---|---|
| `core` | The four kernel types: `ErrorCode` (see `errors`), `ResourceRef`, `CostEvent`, `DataClass`, plus `ModelRef` (`{ address, fingerprint, quantization }`) |
| `errors` | A **closed** list of typed errors with family, HTTP status and fallback behavior. `classifyProviderSignal` maps raw provider signals into it |
| `service` | `ModelHostService` (wake / call / release) and `ServeDriver` (what a provider implements) |
| `transport` | `Transport`: an already-authenticated request, signature included. A driver never receives a key. `createRelayTransport` talks to a signing relay with a placeholder token |
| `websocket`, `exclusive` | `createWebSocketTransport`: a long-lived two-way session with the same no-credential rule as `transport`, socket implementation injectable. `BailGate`: an exclusive lease (one client at a time), freed on release, on disconnection and after an idle timeout |
| `registry`, `target` | Model registry entries (with evaluation metadata, so a future base can be entered before it is served) and the target model |
| `adapter` | Portability check: an adapter is served `hot`, `merged` (blue/green) or is `impossible`; `adapterHasEffect` proves a hot adapter really changes outputs |
| `lease` | Leases and the hold strategy: pin min replicas + repeated wake pings + a `lease_alive` gauge + a hard stop |
| `placement` | Pure: hard constraints, ordering by score (catalog cost x credit factor), a reason for every refusal |
| `fallback` | Machine fallback for a wake only, with resting pairs and cancellation of what is pending |
| `ensure-ready` | The wake loop that applies the lease strategy and the wait limits |
| `@agentproto/model-host/testing` | `FakeClock` and `FakeDriver` with scripted failures (queue, quota, interruption, 503 + Retry-After, unqualified target, network down) |

## Rules the contract encodes

- Only `capacity`, `quota` and `provider_down` errors move a wake to the next rung. Never in the middle of a stream.
- `503 + Retry-After` from a target that is waking is `wake_in_progress`: not a failure.
- No fallback to a target that is not qualified for the requested base, quantization, image and optional adapter artifact SHA-256. Adapter digests are 64 lowercase hexadecimal characters without a `sha256:` prefix; omit the digest for the unadapted base.
- No resource without an automatic stop at the provider may serve.
- Two numbers, never mixed: the **catalog cost** (budgets, alerts, ceilings) and the **placement score** (catalog cost x credit factor).
- Data classes propagate: a merged artifact has the stricter class of its base and adapter.

## Status

Experimental: the types may change between 0.x versions.

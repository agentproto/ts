# @agentproto/model-host

## 0.2.0

### Minor Changes

- 41ebb97: Include the optional adapter artifact digest in placement qualification so a base model and distinct adapters cannot share a qualification accidentally.
- 1b20583: Add a WebSocket transport next to the request / response one, and an exclusive lease for targets that take one client at a time. `createWebSocketTransport` keeps the credential inside the transport (handshake header only, relative paths only, no clear-text outside loopback) and takes an injectable socket implementation. `BailGate` is a pure single-holder gate: a second caller is refused with a retry hint, and the bail is freed on release, on disconnection (client, remote, error) and after an idle timeout, in which case the session closes the socket. No new runtime dependency.

## 0.1.0

### Minor Changes

- 8b7afa7: New experimental package `@agentproto/model-host` (v0): a provider-neutral contract for hosting and serving models on rented compute. It ships the four kernel types (error code, resource reference, cost event, data class), a closed list of typed errors (capacity, quota, budget, rule, credentials, provider down, invalid request, and a non-failure `wake_in_progress`), the `ModelHostService` and `ServeDriver` interfaces, a key-free `Transport` with a placeholder-token relay transport, a lease and hold strategy, a pure placement module (hard constraints, score, reasons for every refusal), a machine-fallback module, an adapter portability check (hot, merged or impossible), and a `testing` entry point with a virtual clock and a scripted fake driver.

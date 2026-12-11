# @agentproto/model-host

## 0.1.0

### Minor Changes

- 8b7afa7: New experimental package `@agentproto/model-host` (v0): a provider-neutral contract for hosting and serving models on rented compute. It ships the four kernel types (error code, resource reference, cost event, data class), a closed list of typed errors (capacity, quota, budget, rule, credentials, provider down, invalid request, and a non-failure `wake_in_progress`), the `ModelHostService` and `ServeDriver` interfaces, a key-free `Transport` with a placeholder-token relay transport, a lease and hold strategy, a pure placement module (hard constraints, score, reasons for every refusal), a machine-fallback module, an adapter portability check (hot, merged or impossible), and a `testing` entry point with a virtual clock and a scripted fake driver.

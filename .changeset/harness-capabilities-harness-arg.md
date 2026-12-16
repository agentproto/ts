---
"@agentproto/runtime": patch
---

`harness_capabilities` now takes the canonical `harness` argument (`adapter` stays as a deprecated alias and adds a warning; passing both with different values is an error). Unresolved-slug errors and hints say "harness" instead of "adapter"; the shared slug-hint helpers are renamed to `harness-slug-hint.ts` (`authProfileAsHarnessHint`, `gatewayAsHarnessHint`). The `adapter_not_found` error code is unchanged.

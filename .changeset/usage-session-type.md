---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Add a session-type dimension to the usage rollup. A new `SessionType` (`local` | `sandbox` | `ci`) and `deriveSessionType()` classify a session from fields that already exist on its descriptor — an `origin` starting `ci:` is `ci`, one starting `sandbox:` or a descriptor carrying `sandboxId` / `sandboxDeliveryTarget` is `sandbox`, and anything else, including an absent or unknown origin, is `local`. `rollupUsage()` now returns a `byType` breakdown that partitions `total` like the other axes, the `usage_rollup` tool accepts `type` in `groupBy` and returns `byType`, and `agentproto usage` prints a `by type` section.

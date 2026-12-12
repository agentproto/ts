---
"@agentproto/model-host": minor
---

Target contract: lane kind, per-token or hourly pricing with billing step and minimum (`tokenCostEur`, `hourlyCostEur`), capacity limits, accepted artifact formats; `ModelRef.format`; driver `scale(n)` (with `scaleTo` fallback to `setMinReplicas`) and optional `publish` / `unpublish` / `verify`. FakeDriver extended accordingly. Capacity fields (`limits`, `kind`) are declarative: only FakeDriver enforces `maxReplicas`.

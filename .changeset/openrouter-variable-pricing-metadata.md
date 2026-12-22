---
"@agentproto/apps": patch
"@agentproto/catalog-sync": patch
"@agentproto/cli": patch
"@agentproto/model-catalog": minor
"@agentproto/model-intel": patch
"@agentproto/runtime": minor
---

Map variable OpenRouter pricing to an explicit `variablePricing` flag: expose cache/reasoning metadata when supplied, treat 0/0 placeholders on variable-priced routes as unpriced (not free) in pricing, diffing, snapshots, usage and billing fallback paths, and label them as "variable pricing" in CLI and UI renderers.

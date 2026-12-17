---
"@agentproto/runtime": minor
---

Validate bundle names at `agent_start`: add `bundleValidation: "warn" | "strict"` and the daemon config key `defaults.spawn.bundleValidation`. `warn` (default) skips unknown bundle ids with a warning that suggests close valid names and lists all valid bundles; `strict` refuses the spawn with error `unknown_bundle` and the list of valid names.

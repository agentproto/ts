---
"@agentproto/runtime": patch
"@agentproto/routine": patch
---

Relocate the runtime package's single-domain test files from `src/__tests__/` into each domain folder's own `__tests__/` (no behaviour change, tests only), refresh the paths in comments and the `gen:daemon-tool-names` script that the move invalidated, and correct one stale test-path mention in the routine README.

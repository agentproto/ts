---
"@agentproto/runtime": patch
---

Move the PR provenance footer code, the gh sub-command buckets, the gh runner and the egress meter into a private package embedded in the runtime bundle. The public `@agentproto/runtime/pr-provenance` sub-path and every runtime export keep the same surface.

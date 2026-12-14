---
"@agentproto/runtime": minor
---

Command guard: workspace-wide builds and suites are refused at once in active mode. An unscoped `build` / `test` / `check-types` from a workspace root, `-r`, or an unscoped root `turbo run` no longer waits up to the max wait: the shim exits 1 right away, tells the agent to push and read CI, and lists what stays allowed (one package, one test file, a dependency build). `AGENTPROTO_COMMAND_GUARD_BROAD=queue` (or a `broad` file) restores queueing, and `AGENTPROTO_COMMAND_GUARD_ALLOW` still lets one command through. A dependency-graph filter (`--filter <pkg>^...`) is now heavy and holds one slot for the whole run instead of passing as targeted, and a package-level `turbo.json` that `extends` the root is no longer mistaken for the repo root.

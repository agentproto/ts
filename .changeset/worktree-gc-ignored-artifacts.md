---
"@agentproto/cli": minor
"@agentproto/runtime": minor
"@agentproto/worktree": minor
---

Worktree gc counts gitignored entries that are not reconstructible artifacts as dirt: a worktree holding an ignored directory no artifact pattern explains (`node_modules`, `dist`, `build`, `.turbo`, caches — configurable via `ignoredArtifacts` / `--ignored-artifacts`, `[]` counts everything) now salvages (archived, then removed only under `--salvage-dirty`) or holds instead of being reclaimed as clean, and a salvage archives those ignored entries under `ignored/` with a manifest record.

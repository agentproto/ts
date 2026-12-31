---
"@agentproto/cli": minor
"@agentproto/runtime": minor
---

`sessions migrate` (CLI, HTTP, MCP) now refuses with `uncommitted_not_delivered` when the latest checkpoint reports uncommitted files that never reached the remote, names the files, and leaves the old sandbox box running; pass `--discard-uncommitted` (or `discardUncommitted: true`) to migrate with only the pushed commits. When the snapshot is not pushed, the host saves it as a private 0600 patch and reports the real path or that no copy was saved. Sessions that die at start now record a readable `lastError`, and turn-retry's skip reason includes it.

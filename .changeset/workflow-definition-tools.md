---
"@agentproto/runtime": minor
"@agentproto/workflow": minor
---

Add `workflow_definition_list` and `workflow_definition_get`, read-only MCP tools that list and read WORKFLOW.md definitions (not runs) from registered workspaces, installed apps and the daemon home, with qualified refs, shadowed duplicates and a per-entry error instead of a failed call. The workflow registry resolver now also accepts the WORKFLOW.md files an owner declares one by one. Folder-derived entries whose id cannot form a valid reference are listed as errors with `addressable: false` and no `ref`.

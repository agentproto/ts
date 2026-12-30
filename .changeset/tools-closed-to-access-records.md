---
"@agentproto/runtime": minor
"@agentproto/cli": patch
"@agentproto/worktree": patch
"@agentproto/mcp-server": minor
---

The daemon's tools that write at a path their caller chose (file tools, app data, data dir placement, `review_export`, `workflow_publish`, the doctype verbs) refuse the host's access records, their journal, and `config.json` with its lock, and any removal or move of a folder that contains them. `worktree_gc` keeps a worktree that holds them. `createMcpServer` takes an `assertWritable` option for the doctype verbs.

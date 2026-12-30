---
"@agentproto/runtime": minor
"@agentproto/mcp-server": minor
---

The daemon's tools are closed out of an agentproto home except where named: they write only below `app-data/`, `app-state/`, `workspaces/`, `worktrees/`, `runs/` and the `data/` folders of installed apps, and no longer read or copy its secrets, backups and unknown files. A symbolic link leading to one is refused too. `createMcpServer` takes an `assertReadable` option for the `load_*`, `list_*` and `resolve_*` verbs. `docs/reference/protected-files.md` says what is open and what stops working.

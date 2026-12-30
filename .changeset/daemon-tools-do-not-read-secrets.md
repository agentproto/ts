---
"@agentproto/runtime": minor
"@agentproto/mcp-server": minor
---

In an agentproto home, the daemon's tools now read, copy and write only what is named open. They write below `app-data/`, `app-state/`, `runs/`, `worktrees/` and the data folders of installed apps, never a run's journal or, in place, an app's ledger. They read a short list of records and folders. A symbolic link is judged by where it leads. `createMcpServer` takes an `assertReadable` option for the `load_*`, `list_*` and `resolve_*` verbs. `docs/reference/protected-files.md` says what is open and what stops working.

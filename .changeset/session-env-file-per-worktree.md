---
"@agentproto/worktree": minor
"@agentproto/runtime": minor
---

Per-worktree session env file (`<git-dir>/agentproto/session.env`). `worktree.provision` creates it empty before the setup hooks run and hands every hook its path in `AGENTPROTO_SESSION_ENV_FILE`; a hook appends `KEY=VALUE` / `export KEY=VALUE` lines (GitHub Actions' `$GITHUB_ENV`, scoped to one worktree). Every local agent session the daemon spawns with a cwd inside that worktree gets the parsed vars merged into its child env, layered between the ambient `process.env` and the caller's explicit env, with the identity vars still last. Reserved keys (`AGENTPROTO_*`, `PATH`, `HOME`, `NODE_OPTIONS`) are dropped by the parser.

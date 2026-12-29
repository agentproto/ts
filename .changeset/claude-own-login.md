---
"@agentproto/harness": minor
"@agentproto/adapter-claude-code": minor
"@agentproto/auth": minor
"@agentproto/runtime": minor
"@agentproto/cli": minor
"@agentproto/secrets": minor
---

Claude Code sessions use Claude Code's own login instead of a short-lived token read out of it, so a long session no longer ends up signed out when that token expires. A session confined by the filesystem policy, a sandbox box and an explicitly configured token keep the injected token. `agentproto auth connect start claude` logs Claude in without a terminal: open the link, then hand the code the page shows to `agentproto auth connect input <id>` (or `POST /auth/logins/:id/input`). `auth` now shows the Claude account and the real end of its login. A stored Claude login that cannot be read (locked keychain, file without permission) and an API key kept by Claude Code are no longer taken for an absence: they are left alone unless replacing them is asked for.

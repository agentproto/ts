---
"@agentproto/harness": patch
---

An app's session no longer loads the project's local (personal) Claude Code settings, `.claude/settings.local.json`. An app installed from a linked git worktree now starts on Claude Code: it used to be refused because that file belongs to the main checkout, which the session cannot read. Other sessions are unchanged.

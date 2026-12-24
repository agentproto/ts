---
"@agentproto/runtime": minor
---

A harness permission prompt for a tool the daemon itself serves is no longer asked twice when a rule is written for that tool. The daemon now recognises such a tool by the server it mounted for the session (its own gateway, naming that session) together with the harness's tool-name form (verified for Claude Code), never by a name or title a caller supplied. When a rule written for the daemon's target allows, asks about or refuses the tool, the harness's own question is answered yes for that call and the call then meets the daemon's rule at its own door. Any doubt keeps both questions: no rules block, no rule naming the tool, a hooks.json rule on the prompt, a tool that answers approvals, a harness whose form is not verified, or a server that is not the daemon's. A rule written for `harness:<harness>/mcp__agentproto__<tool>` keeps its effect. The internal `isDaemonServedTool` helper (a name-prefix check, not part of the package exports) is removed.

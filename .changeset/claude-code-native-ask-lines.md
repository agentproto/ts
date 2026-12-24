---
"@agentproto/acp": minor
"@agentproto/harness": minor
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

A Claude Code session now starts with the `ask` lines its written rules call for, and the daemon judges the questions those lines raise.

At each start of a Claude Code session (launch, restart, resume, reattach at boot) the daemon reads the written rules and the identities of the session, turns them into native `ask` lines and sends them in `_meta.claudeCode.options.settings` of `session/new` / `session/load` (new `nativeSettings` option of the harness, new `NativeSettings` export). A rule that speaks about a tool, a command or a path makes Claude Code ask about the calls it recognises as matching; rules that cannot be spelled as a line, or that cannot be read (the start then says so in one log line), make it ask about everything. When no written rule touches the agent, nothing is sent and the session starts exactly as before.

The question a line raises reaches the daemon through a new `rulesLook` option of the ACP client and the harness: it tells which permission requests the rules speak about (those are held and judged by the rules read at that moment, like a `permissionHold` session) and which they do not (those keep the answer they always had). A request whose tool name was not established is held, and a look that fails holds the request. A rule never makes a session more permissive than it is: in plan mode the refusal of the plan handler (writes, commands, plan exit, an MCP tool nobody granted) stays, and the look only matters for what that handler would have accepted. An operator's `permissionHold` keeps priority: the lines are added, the look is not.

The lines are computed once per start: a rule written afterwards reaches the session at its next start. The runtime change is one wrapper around the adapter resolver, so every path that starts a Claude Code session gets the same lines. The translator now also keeps a rule's own precise line when a launcher of the chain has no operator (reason `launcher_not_identified`), instead of widening it.

Limit: a session whose adapter runs in a sandbox or on a remote machine does not go through the daemon's adapter resolver on this host, so it gets no lines here.

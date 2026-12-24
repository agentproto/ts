---
"@agentproto/acp": minor
"@agentproto/harness": minor
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

A Claude Code session now starts with the `ask` lines its written rules call for, and the daemon judges the questions those lines raise.

At each start of a Claude Code session (launch, restart, resume, reattach at boot) the daemon reads the written rules and the identities of the session, turns them into native `ask` lines and sends them in `_meta.claudeCode.options.settings` of `session/new` / `session/load` (new `nativeSettings` option of the harness, new `NativeSettings` export). A rule that speaks about a tool, a command or a path makes Claude Code ask about the calls it recognises as matching; rules that cannot be read, or whose seal is missing, make it ask about everything (the start says so in one log line). A rule no line can spell (a category, for instance) writes no line and does not make the harness ask about everything: the session still sends the question to the daemon when the harness asks it, and the start says so in one log line. When no written rule touches the agent, nothing is sent and the session starts exactly as before.

The question a line raises reaches the daemon through a new `rulesLook` option of the ACP client and the harness: it tells which permission requests the rules speak about (those are held and judged by the rules read at that moment, like a `permissionHold` session) and which they do not (those keep the answer they always had). A request whose tool name was not established is held, and a look that fails holds the request. A rule never makes a session more permissive than it is: when a rule speaks about a request, the permission handler is consulted once, and its refusal (in plan mode: writes, commands, plan exit, an MCP tool nobody granted) is the answer; the handler is called at most once per request. The identity the lines are computed under is the one the launch gives (operator, proof, launcher), since the session has no descriptor yet when its adapter starts. An operator's `permissionHold` keeps priority: the lines are added, the look is not.

The lines are computed once per start: a rule written afterwards reaches the session at its next start. The runtime change is one wrapper around the adapter resolver, so every path that starts a Claude Code session gets the same lines. The translator now also keeps a rule's own precise line when a launcher of the chain has no operator (reason `launcher_not_identified`), instead of widening it.

Limit: a session whose adapter runs in a sandbox or on a remote machine does not go through the daemon's adapter resolver on this host, so it gets no lines here.

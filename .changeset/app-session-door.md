---
"@agentproto/adapter-opencode": patch
"@agentproto/command-sandbox": minor
"@agentproto/harness": minor
"@agentproto/cli": minor
"@agentproto/runtime": minor
---

A new setting, `apps.door` (off by default, applied when the daemon restarts), gives each session of an app an access to the daemon of its own.

- The session gets a fresh local address and a secret for each start. Both end with the session, its program or the daemon, and a restarted session gets new ones.
- Through it the session is offered a short list of tools, and only for its own app.
- The other network addresses of this machine are closed to the session and to the commands it runs. A session that cannot be closed this way (no sandbox for it, a harness that cannot do it such as OpenCode, which talks to a local server of its own, or a proxy or a model served on this machine, also when the daemon's own environment names it) does not start.
- `@agentproto/command-sandbox`: zones accept `localPorts`, the only ports of this machine a confined program may reach. It needs the macOS sandbox; elsewhere the call is refused unless the network is closed.
- With it on, the daemon does no pull request, workflow run or git status lookup for such a session.

With the setting off, nothing changes.

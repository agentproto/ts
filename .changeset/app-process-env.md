---
"@agentproto/cli": patch
"@agentproto/command-sandbox": minor
"@agentproto/harness": minor
"@agentproto/runtime": minor
"@agentproto/adapter-claude-sdk": patch
---

App sessions, and the commands they ask the daemon to run, no longer receive the daemon's whole environment. They get a short list of system and network variables, and what the launch sets: an agent keeps the credential chosen for it, or the key of its model's provider when none was chosen. The user's SSH agent is not passed to them. This holds on every machine, also where the operating system offers no confinement. **Behavior change for apps:** an app's agent, or a command it asks for, that relied on another key of the daemon's environment no longer finds it. git runs without the user's global settings in these commands, as in the agent. With `apps.door` on, a session is refused for a local address among what it is given or inherits, not for one elsewhere in the daemon's environment. An app's tools, services and workflow command steps are not affected, nor are the sessions the user starts outside an app.

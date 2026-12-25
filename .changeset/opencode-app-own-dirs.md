---
"@agentproto/harness": minor
"@agentproto/adapter-opencode": minor
---

OpenCode now starts in an app's session on a machine where it never ran: it gets its own cache, settings, data and state directories in the session's directory. **Behavior change:** the user's own OpenCode settings and login are no longer used by app sessions. A session that has no API key, free model or provider of its own is refused before it starts, with the command that adds a key. Sessions the user starts are not affected. Adapters declare this with the new optional `appSessionHome` field.

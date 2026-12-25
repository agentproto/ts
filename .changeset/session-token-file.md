---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

A process a session launches can now prove which session it runs in. At every start of a claude-code or hermes session (spawn, restart, lazy resume, continue-fresh) the daemon writes the session's token to an owner-only file in the session's config dir and puts only its path in `AGENTPROTO_SESSION_TOKEN_FILE`; the token is the same one the daemon mount carries, and a new start replaces it. The CLI presents it, as `x-agentproto-session-token`, only to the loopback daemon that minted it and only for the session it was minted for. Nothing is refused by this change itself.

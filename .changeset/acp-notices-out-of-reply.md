---
"@agentproto/acp": patch
"@agentproto/cli": patch
---

The ACP client now advertises `clientCapabilities.session.notices`, so an agent's own messages (a hook's `systemMessage`, a model fallback) arrive as a `notice` stream event instead of being written into the reply text. The daemon keeps them as `[notice]` lines and transcript records. An agent that follows the notice contract may not send its `info`-level messages at all.

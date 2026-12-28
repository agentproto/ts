---
"@agentproto/runtime": minor
---

`agent_prompt` prompts sent by another session now carry their daemon-attested sender (session id, label and relation) in the same `<agentproto-message>` envelope `message_send` uses, across direct delivery, queued replay and mid-turn steering. An operator prompt (UI, CLI, Telegram) stays raw text, and a slash command still travels verbatim so the adapter sees its leading `/`. A pending `fyi` inbox digest is clearly separated and delivered after the prompt (or as its own `system-prompt` slice for a slash command), never glued above it where it could read as the prompt's sender; the transcript keeps recording the caller's own ask.

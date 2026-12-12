---
"@agentproto/adapter-claude-code-cloud": patch
---

Validate incoming cloud session event payloads with zod before mapping them to ACP updates, instead of casting them to the SDK message type. A malformed payload is now skipped rather than reaching the mapper.

---
"@agentproto/runtime": patch
---

Prevent a late out-of-turn work event from reopening a phantom busy turn after a session already emitted awaiting-input, which left `agent_prompt` stuck in mid-turn.

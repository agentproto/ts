---
"@agentproto/runtime": patch
---

A sandboxed session's relay now starts a turn at the record that opens the
turn its own prompt started, instead of at whatever the box's transcript holds
past the cursor. The box can hold a whole turn no host turn ever read (a typed
message it ran on its own, a turn whose relay an interrupt cut), and the next
prompt replayed it: `agent_prompt` answered `delivered`, then the host turn
closed ~1s later on that older turn's `turn-end`, reporting the older turn's
thoughts and tool calls as the prompt's answer while the prompt's real turn ran
on inside the box and was consumed by the turn after it. The relay skips those
records (its `turn-end` included) and waits for its own turn; a stream that
begins mid-turn, with no prompt record to identify it by, still relays as
before.

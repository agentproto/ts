---
"@agentproto/runtime": patch
---

`POST /sessions/:id/prompt?wait=false` now accepts a `dedupeKey` (1 to 200
characters, the same retry-safe admission key `agent_prompt` already had). A
client that lost the reply and resends the same key gets `delivery: "duplicate"`
and the prompt is neither run nor queued a second time; an empty or non-string
key is a 400.

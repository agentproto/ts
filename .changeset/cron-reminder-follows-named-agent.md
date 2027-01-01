---
"@agentproto/runtime": patch
"@agentproto/cli": patch
"@agentproto/skill-pack-agentproto": patch
---

A `prompt-session` cron job now follows a named agent across sessions. A session id of a named agent (a root session with an operator label that has been relaunched, handed over or is permanent) is recorded as that agent's label on create and update, and the answer says which target was kept. Older jobs follow the declared successor of their session, then the only live session of the agent; two live holders fail the run instead of guessing. A job's owner is followed the same way. A failed `prompt-session` run is now told to the job's recipient, or marked `unaddressed` for the operator webhook.

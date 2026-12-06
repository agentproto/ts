---
"@agentproto/runtime": patch
---

Cron `prompt-session` jobs no longer fail when two jobs target the same session within the same few milliseconds. If `sendPrompt` reports the session is mid-turn after the busy flag was read as idle, the tick is now parked in the session's prompt queue (same as a tick that lands on a busy session) instead of erroring and counting toward auto-pause.

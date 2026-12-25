---
"@agentproto/runtime": patch
---

A `prompt-session` cron no longer piles up prompts, or loses one, when its target is mid-turn.

- A job keeps one waiting prompt per session. Each new fire refreshes it instead of adding another, and a scheduled fire is no longer dropped because a manual run of the same slot was already delivered.
- A job that follows a retired session to its successor queues behind that successor when it is busy, instead of failing.
- A job that targets an agent label resumes the newest session with that label when it ended on its own and has no process id, as a job that targets a session id already did. It no longer revives an older session with the same label when the newest one was stopped on purpose.
- When the target was stopped, archived or replaced, the run's error says which, and names `session_restart` and `cron_update`. A cron still never wakes such a session.

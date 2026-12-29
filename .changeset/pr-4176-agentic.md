---
"@agentproto/runtime": patch
---

Give stub terminals in runtime tests PIDs above the OS maximum and add a guard test so a stub PID can never signal a real process (such as the test runner) when a session sweep runs.

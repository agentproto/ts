---
"@agentproto/runtime": minor
---

Session side of tool-call detach: a new `tool-job` waitingOn kind lists each open detached tool job, the idle reaper and the task wake spare a session that holds one (`holdsToolJob`), `tool-job:` report prompts are never matched as the answer to a structured question and count as automated sources, and `tool-jobs/delivery-port.ts` and `tool-jobs/session-state.ts` add the report delivery port and the session adapters.

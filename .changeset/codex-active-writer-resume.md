---
"@agentproto/harness": patch
---

Resuming a codex session right after its previous process stopped no longer fails. Codex keeps the thread reserved for a few seconds and refuses `session/load` with `data.reason: "thread_active_writer"`; the ACP arm now repeats that request for up to 20 seconds, then reports that the session is still open in another client. Other errors are not retried. The `native-resume` continuation strategy keeps the stored session id on that refusal instead of forgetting it and starting a blank session.

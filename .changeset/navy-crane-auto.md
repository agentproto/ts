---
"@agentproto/runtime": patch
---

The session that started a workflow run (`workflow_start`, `workflow_run_file`) is now woken when the run succeeds or fails: the outcome notice is `next-turn` instead of `fyi`, so an idle caller starts a turn and a busy one gets it after its current turn. An external session (a Desktop conversation the daemon cannot prompt) is not woken: the notice waits in its inbox, as before, unless the host enabled the Claude socket or Codex Desktop wake. This applies to every host, with no setting to turn on. Approval and input pauses still only land in the caller's inbox. A run nobody asked for (no caller session) sends no notice, as before, and a failed delivery never affects the run. `workflow_retry` now passes the calling session to the runner: the session that retries a run is the one told about the new run, not the original caller; a retry with no calling session (HTTP, operator, automatic resume after a restart) still tells the original caller.

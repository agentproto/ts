---
"@agentproto/runtime": patch
---

The session that started a workflow run (`workflow_start`, `workflow_run_file`, or a retry of one) is now woken when the run succeeds or fails: the outcome notice is `next-turn` instead of `fyi`, so an idle caller starts a turn and a busy one gets it after its current turn. This applies to every host, with no setting to turn on. Approval and input pauses still only land in the caller's inbox. A run nobody asked for (no caller session) sends no notice, as before, and a failed delivery never affects the run.

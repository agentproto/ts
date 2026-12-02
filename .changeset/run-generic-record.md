---
"@agentproto/run": minor
---

Add the AIP-58 generic run record. `RunRecord` models the spec's run resource (`kind` workflow, app, routine or tool, `ref`, `input`, `parentRunId` and `rootRunId`, `steps`, `runner.hostId`, `spend`, `output`, `artifacts` with sha256) stored at `<runsRoot>/<runId>/run.json`. `createRunRecord`, `readRunRecord`, `updateRunRecord`, `listChildRunRecords` and `addRunArtifact` write atomically, validate on read, refuse illegal status transitions and edits to a terminal run, make a child inherit its parent's `rootRunId`, and compute an artifact's sha256 from the file. `WorkflowRun` and the existing exports are unchanged.

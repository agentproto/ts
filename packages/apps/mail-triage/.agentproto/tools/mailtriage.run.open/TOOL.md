---
schema: agentproto/tool/v1
id: mailtriage.run.open
name: Open a triage pass
description: >-
  Creates the report of a pass in the started state and returns its id. Call
  it before the pass begins and hand the id to mailtriage.run.record.
version: 0.3.0
approval: auto
inputs:
  type: object
  properties:
    source:
      type: string
      enum: [pass, imported]
    run_ref:
      type: string
      description: Optional id of the execution or session, used to link to it.
  additionalProperties: false
outputs:
  type: object
  required: [id, started_at, status, source]
  properties:
    id: { type: string }
    started_at: { type: string }
    status: { type: string, enum: [started] }
    source: { type: string, enum: [pass, imported] }
---

Writes the app's own data (`runs/<id>.json`, `runs/index.json`) and nothing
else. Proposed agreement level: `auto`. The rule in force for this tool is
the one in the shared tool-mode configuration.

A pass that stays `started` longer than `stale_after_min` (in
`settings.json`) is reported as failed when it is read.

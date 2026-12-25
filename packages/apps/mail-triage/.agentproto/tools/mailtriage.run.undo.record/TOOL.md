---
schema: agentproto/tool/v1
id: mailtriage.run.undo.record
name: Record that a triage pass was undone
description: >-
  Notes in the pass file and in the index that a pass was undone in the
  mailbox, with the number of mails put back per family. Nothing is erased.
version: 0.3.0
approval: auto
inputs:
  type: object
  required: [run_id, families]
  properties:
    run_id:
      type: string
    families:
      type: array
      minItems: 1
      items:
        type: object
        required: [id]
        properties:
          id: { type: string, description: A family of the pass. }
          restored: { type: [integer, "null"], description: Mails put back; null when the mailbox did not say. }
        additionalProperties: false
  additionalProperties: false
outputs:
  type: object
  required: [id, status, undone_at]
  properties:
    id: { type: string }
    status: { type: string, enum: [undone] }
    undone_at: { type: string }
---

Writes the app's own data (`runs/<id>.json`, `runs/index.json`) and nothing
else; it never touches the mailbox. Proposed agreement level: `auto`: it only
notes what the operator's own screen already did. Only a pass that has a
successful report can be marked undone, once.

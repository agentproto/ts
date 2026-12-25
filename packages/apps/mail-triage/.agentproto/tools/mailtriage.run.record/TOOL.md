---
schema: agentproto/tool/v1
id: mailtriage.run.record
name: Record a triage pass
description: >-
  Completes a pass opened by mailtriage.run.open with its report: per family
  the candidates, the filed, the remaining, the held by the guard, whether
  the pass was cut short, the action and the filed mails; the waiting list
  and the errors. Updates the index and the waiting list.
version: 0.3.0
approval: auto
inputs:
  type: object
  required: [run_id, report]
  properties:
    run_id:
      type: string
    report:
      type: object
      required: [status, reached_mailbox]
      properties:
        status: { type: string, enum: [succeeded, failed] }
        reached_mailbox:
          type: boolean
          description: False when the mailbox could not be reached; every count, the drafts and replies included, is then not measured, not zero.
        finished_at: { type: string }
        run_ref: { type: string }
        drafts_created: { type: [integer, "null"] }
        replies_sent: { type: [integer, "null"] }
        families:
          type: array
          items:
            type: object
            required: [id, action]
            properties:
              id: { type: string }
              action: { type: string, description: "label, mark_read or trash" }
              candidates: { type: [integer, "null"] }
              filed: { type: [integer, "null"] }
              remaining: { type: [integer, "null"] }
              held_by_guard: { type: [integer, "null"] }
              truncated: { type: [boolean, "null"] }
              filed_mails:
                type: array
                items:
                  type: object
                  required: [id, from, subject]
                  properties:
                    id: { type: string }
                    from: { type: string }
                    subject: { type: string }
        waiting:
          type: array
          items:
            type: object
            required: [from, subject, reason]
            properties:
              id: { type: string }
              from: { type: string }
              subject: { type: string }
              reason: { type: string }
              received_at: { type: string, description: "ISO date the mail arrived" }
              thread_id: { type: string, description: "id of the conversation, as the mailbox connector names it" }
        errors:
          type: array
          items:
            type: object
            required: [message]
            properties:
              message: { type: string }
              family: { type: string }
              retried: { type: boolean }
  additionalProperties: false
outputs:
  type: object
  required: [id, status, finished_at, reached_mailbox]
  properties:
    id: { type: string }
    status: { type: string, enum: [succeeded, failed] }
    finished_at: { type: string }
    reached_mailbox: { type: boolean }
---

Writes the app's own data (`runs/<id>.json`, `runs/index.json`,
`waiting.json`) and nothing else. Proposed agreement level: `auto`.

The report travels as one command-line argument, so it is refused above 112 KiB with a message asking for fewer filed mails. Past the operating system cap of one argument (about 128 KiB on Linux) the launch fails before the script runs (`E2BIG`). Passing the report on stdin is planned for the `cli` driver; until then keep reports small.

It checks only the minimal shape of the report; the workflow's output schema
is what validates the content in depth. A report always replaces a failure
(including one derived from a pass that stayed started too long); a pass
that already has a successful report is refused. The waiting list is
replaced only when the mailbox was reached and the report carries a
`waiting` list.

---
schema: agentproto/tool/v1
id: mailtriage.run.list
name: List triage passes
description: >-
  Lists passes, newest first and paginated, with filters on the period, the
  family and failures, plus the totals for the day, the week and the month
  and the health of the triage.
version: 0.3.1
approval: auto
timeout_ms: 30000
inputs:
  type: object
  properties:
    from: { type: string, description: ISO date; passes started at or after it }
    to: { type: string, description: ISO date; passes started at or before it }
    family: { type: string }
    failed_only: { type: boolean }
    limit: { type: integer, minimum: 1, maximum: 100 }
    cursor: { type: string }
  additionalProperties: false
outputs:
  type: object
  required: [runs, total_matching, next_cursor, totals, health]
  properties:
    runs: { type: array, items: { type: object } }
    total_matching: { type: integer }
    next_cursor: { type: [string, "null"] }
    totals:
      type: object
      description: Per day, week and month; a counter that was not measured is null.
    health:
      type: object
---

Read-only on the app's own data. Proposed agreement level: `auto`.

A pass left started longer than `stale_after_min` is listed as `failed`; the
file is not rewritten. Totals and health cover the whole history, whatever
the filters.

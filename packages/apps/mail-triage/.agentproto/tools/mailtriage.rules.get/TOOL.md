---
schema: agentproto/tool/v1
id: mailtriage.rules.get
name: Get triage rules
description: >-
  Returns the triage rules as the exact queries to run, in order. Each query
  is the family query plus the guard (a family that opts out keeps only the
  never-file exclusions, and `guard_applied` says which); each family carries its cap and
  whether it is switched off.
version: 0.3.1
approval: auto
timeout_ms: 30000
inputs:
  type: object
  properties: {}
  additionalProperties: false
outputs:
  type: object
  required: [guard, never_file, families]
  properties:
    guard:
      type: string
    never_file:
      type: array
      items: { type: string }
    families:
      type: array
      items:
        type: object
        required: [id, name, enabled, rank, action, query, cap, guard_applied]
        properties:
          id: { type: string }
          name: { type: string }
          enabled: { type: boolean }
          rank: { type: integer }
          action: { type: string }
          label_name: { type: [string, "null"] }
          label_id: { type: [string, "null"] }
          guard_applied: { type: boolean }
          query: { type: [string, "null"] }
          cap: { type: integer }
---

Read-only. Proposed agreement level: `auto`. Reads `rules.json` and
`settings.json` from the app data directory; writes nothing. The rule in
force for this tool is the one in the shared tool-mode configuration.

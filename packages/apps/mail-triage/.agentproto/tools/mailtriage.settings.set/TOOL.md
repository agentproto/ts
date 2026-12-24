---
schema: agentproto/tool/v1
id: mailtriage.settings.set
name: Change a Mail Triage setting
description: >-
  Patches the app's settings: the chosen connection and mailbox, the link to
  the host's connections page, the default cap and the stale-pass delay.
  Unknown keys are refused.
version: 0.3.0
approval: auto
inputs:
  type: object
  required: [patch]
  properties:
    patch:
      type: object
      description: Only the fields to change.
      properties:
        connection: { type: [string, "null"] }
        mailbox: { type: [string, "null"] }
        connections_url:
          type: string
          description: An http(s) address, a path on the host such as /connections, or empty for none.
        caps:
          type: object
          required: [default]
          properties:
            default: { type: integer, minimum: 1, maximum: 1000 }
          additionalProperties: false
        stale_after_min: { type: integer, minimum: 5, maximum: 1440 }
      additionalProperties: false
  additionalProperties: false
outputs:
  type: object
  required: [settings]
  properties:
    settings: { type: object }
---

Writes `settings.json` in the app data directory, field by field, and no
other file. Proposed agreement level: `auto`: it is what the Settings page
calls. The rule in force for this tool is the one in the shared tool-mode
configuration.

---
schema: app/v1
id: '@agentproto/mail-triage'
name: Mail Triage
version: 0.3.0
description: >-
  Files low-value mail by rule. The rules are data: families of mail, a
  guard that protects what must stay in the inbox, an order and a cap. One
  tool composes every query from that data, so what a screen shows is what
  an agent runs.
agents:
  - id: '@agentproto/triager'
    path: .agentproto/agents/triager/AGENT.md
workflows: []
exposes:
  prefix: mailtriage
  tools:
    - id: mailtriage.rules.get
      mcpName: rules_get
      access: read
      description: >-
        Returns the triage rules as the exact queries to run, in order, each
        with the guard and the cap already applied.
data:
  dictionary: .agentproto/DATA.md
  seed: .agentproto/seed
  enforce: warn
---

Files low-value mail by rule. See README.md for the principles the app
follows and the level of agreement each write tool recommends.

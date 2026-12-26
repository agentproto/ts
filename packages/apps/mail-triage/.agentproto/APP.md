---
schema: app/v1
id: '@agentproto/mail-triage'
name: Mail Triage
version: 0.4.0
description: >-
  Files low-value mail by rule. The rules are data: families of mail, a
  guard that protects what must stay in the inbox, an order and a cap. One
  tool composes every query from that data, so what a screen shows is what
  an agent runs.
agents:
  - id: '@agentproto/assistant'
    path: .agentproto/agents/assistant/AGENT.md
  - id: '@agentproto/triager'
    path: .agentproto/agents/triager/AGENT.md
  - id: '@agentproto/reply-writer'
    path: .agentproto/agents/reply-writer/AGENT.md
workflows:
  - id: draft-reply
    path: .agentproto/workflows/draft-reply/WORKFLOW.md
exposes:
  prefix: mailtriage
  tools:
    - id: mailtriage.rules.get
      mcpName: rules_get
      access: read
      description: >-
        Returns the triage rules as the exact queries to run, in order, each
        with the guard and the cap already applied.
    - id: mailtriage.run.open
      mcpName: run_open
      access: write
      description: >-
        Creates the report of a triage pass in the started state and returns
        its id.
    - id: mailtriage.run.record
      mcpName: run_record
      access: write
      description: >-
        Completes a pass with its report, updates the index and the waiting
        list.
    - id: mailtriage.run.undo.record
      mcpName: run_undo_record
      access: write
      description: >-
        Notes that a pass was undone in the mailbox, in the pass file and the
        index; nothing is erased.
    - id: mailtriage.run.list
      mcpName: run_list
      access: read
      description: >-
        Lists passes with filters, plus the totals for the day, the week and
        the month and the health of the triage.
    - id: mailtriage.settings.set
      mcpName: settings_set
      access: write
      description: >-
        Patches the app's settings (connection, mailbox, connections link,
        default cap, stale-pass delay); unknown keys are refused.
# The triager reads these two write tools by name; an app_run session sees an exposed
# write tool only through its own app's requires.apps grant (optional: an older install lacks them).
requires:
  apps:
    - id: '@agentproto/mail-triage'
      optional: true
      tools: [mailtriage_run_open, mailtriage_run_record]
ui:
  path: .agentproto/ui/index.html
  title: Mail Triage
  tools:
    - mailtriage.rules.get
    - mailtriage.run.list
    - mailtriage.run.undo.record
    - mailtriage.settings.set
    - mcp_imported_call
    - mcp_imported_list
    - app_data_read
    - tool_modes_get
    - permissions_explain
    - routine_list
    - routine_set_enabled
    - routine_trigger
    - workflow_list
    - workflow_status
    - app_run
    - app_status
data:
  dictionary: .agentproto/DATA.md
  seed: .agentproto/seed
  enforce: warn
---

Files low-value mail by rule. See README.md for the principles the app
follows and the level of agreement each write tool recommends.

The first agent listed is the app's main agent: change requests from the
screen go to it, and the screen lists it first.

---
name: Draft a reply
id: draft-reply
description: >-
  Has the reply writer draft a reply to one mail thread. The agent's only daemon
  tool reads the triage rules, and it cannot send, file or read a mailbox,
  so the workflow only returns text.
version: 0.1.0
inputs:
  type: object
  required: [thread]
  properties:
    thread:
      type: object
      description: The thread to answer.
      required: [sender, subject, messages]
      properties:
        sender:
          type: string
        subject:
          type: string
        messages:
          type: array
          items:
            type: object
            required: [from, date, text]
            properties:
              from:
                type: string
              date:
                type: string
              text:
                type: string
    instruction:
      type: string
      description: Optional guidance for the reply.
outputs: {}
steps:
  - id: draft
    kind: agent
    agent:
      ref: "@agentproto/reply-writer"
    prompt: |
      Write a reply to this mail thread.

      {{#instruction}}
      Instruction from the user: {{instruction}}
      {{/instruction}}

      Thread (JSON: sender, subject, messages with from, date and text):
      {{input.thread}}
    outputSchema:
      type: object
      required: [subject, body]
      additionalProperties: false
      properties:
        subject:
          type: string
          minLength: 1
          maxLength: 300
        body:
          type: string
          minLength: 1
          maxLength: 8000
---

One agent step. The thread reaches the prompt as JSON, and the instruction line appears only when one is given. The reply writer's only daemon tool reads the triage rules; it cannot send, file or read a mailbox, so the workflow returns a subject and a body and does nothing else.

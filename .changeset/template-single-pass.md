---
"@agentproto/workflow-runtime": patch
---

Workflow templates are rendered in a single pass: a value inserted into a prompt is no longer re-expanded as template text.

Sections of the same name now nest by balancing their open and close tags. As a side effect, a false outer section drops its whole block, where it used to leave the text after the inner close and a stray `{{/name}}`.

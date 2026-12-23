---
"@agentproto/workflow-runtime": patch
---

Workflow input and JSON Schema validation now compiles each distinct schema once. The shared Ajv instance was keyed on the schema object, and Ajv keeps every schema it compiles. Each `validateWorkflowInput` call (which normalizes `inputs` into a new object) and each re-read WORKFLOW.md compiled again and grew the instance for good: about 3 500 compiled schemas an hour in a long-running daemon. Validators are now keyed on the schema's JSON text, and past `MAX_COMPILED_SCHEMAS` (512) distinct schemas the Ajv instance is replaced.

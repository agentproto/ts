---
name: Removed secrets
id: removed-secrets
description: Declarative workflow that wrongly declares secrets on the manifest.
version: 0.1.0
inputs: {}
outputs: {}
secrets:
  - API_TOKEN
steps:
  - id: only
    kind: tool
    tool: demo.echo
---

Secrets belong to the driver of the tool step.

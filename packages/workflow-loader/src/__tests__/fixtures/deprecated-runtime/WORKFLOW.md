---
name: Deprecated runtime
id: deprecated-runtime
description: Declarative workflow that still carries the deprecated runtime and requires blocks.
version: 0.1.0
inputs: {}
outputs: {}
runtime:
  engine: subprocess
requires:
  network: [example.test]
steps:
  - id: only
    kind: tool
    tool: demo.echo
---

Declarative workflow with deprecated manifest fields.

---
"@agentproto/workflow": patch
"@agentproto/workflow-loader": patch
"@agentproto/cli": patch
---

A WORKFLOW.md is orchestration only. `entry`, `runtime` and `requires` on the manifest are now deprecated aliases: still accepted, with a warning. `code`, `run`, `runner`, `secrets` and `network` on the manifest are rejected with a message naming the DRIVER field to use. Migration for authors: move runner, secrets and egress settings from the manifest to the DRIVER of each tool step (`driver.runner`, `driver.auth.ref`, `driver.network.egress`), and declare the step graph in the manifest instead of `entry`. `app validate` also rejects a manifest that mixes the legacy form with manifest-level `secrets`, `network`, `run` or `code`. `reconcileEntry` now names a step present on only one side.

---
"@agentproto/runtime": patch
---

The `workflows` an agent card declares are now resolved at reconcile, and a routine of the card can target one by its id (the `id` of its `WORKFLOW.md`), the way an app routine targets a workflow its app bundles.

An entry is a file or a folder holding `WORKFLOW.md` (`./` starts at the card's folder, any other path at the workspace root or the app's folder, neither may leave it). One that cannot be found, or a registry reference, is reported with the card key and blocks neither the other entries nor the other cards. A `workflows` entry never creates a cron, and the consent fingerprint of a routine targeting a card workflow covers the resolved file and its content like any other workflow target.

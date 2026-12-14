---
"@agentproto/runtime": minor
---

One target grammar for permissions and approvals (`permissions/target-id.ts`):
`agentproto/<name>`, `app:<appId>/<toolId>`, `action:<id>`, `<alias>/<tool>`,
`harness:<harness>/<tool>` and `workflow:<workflowId>/<stepId>`, with the same
trailing-`*` prefix matching everywhere. The action gate and the tool-mode
target check now rest on it, so their verdicts do not change.

An approval request may carry an optional `target` next to `kind`; a record
without one is read through `targetOfKind(kind)`, so no record is migrated.
The app-tool and imported-tool producers now write `target`.

The mode principal is resolved by `principalOfOrigin`: a harness, workflow or
cron call uses the root of its lineage, the caller session otherwise, and the
daemon owner when there is no session. `harness:` and `workflow:` parse and
match but no call site produces them yet.

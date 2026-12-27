---
"@agentproto/workflow": minor
---

Add `@agentproto/workflow/registry`: `scanWorkflowScopes` lists the WORKFLOW.md definitions found under workspace, app and created scope folders (read-only, a broken file or a symlink leaving its root never throws), and `resolveWorkflow` resolves a bare id by precedence workspace > app > created or a qualified ref (`ws:<slug>/<id>`, `app:<appId>/<id>`, `created:<id>`), reporting shadowed duplicates and refusing an ambiguous bare id.

---
"@agentproto/runtime": patch
---

The `gh` provenance shim now stamps the footer on a new `gh pr comment` and `gh issue comment`, after the body the server holds. The repo skip list, the owner list and the provenance switch apply to comments as they do to `gh pr create`; `--edit-last` and `--delete-last` pass through untouched, and a failed footer write never changes gh's exit code.

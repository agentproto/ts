---
"@agentproto/runtime": minor
---

`review_run` takes a new optional `loop: { maxRounds, workerSessionId }` (1 to 5 rounds, with `wait: false`). On `block` the daemon sends the findings to the author session, waits for the end of that turn and reviews the new commits; every round reads the whole range, under the manifest, rubrics and packs of the first one. A `pass` counts only if HEAD is still the reviewed commit and tracked files are clean. A stop other than `pass` or a cancel opens one request in the approvals inbox, and answering it merges nothing and changes no verdict. The caller needs the right to `agent_prompt` the author, and neither the author nor a session launched from it can cancel a loop it did not start. `review_status` and `review_cancel` accept the loop id; loop state is lost on a daemon restart. Without `loop`, `review_run` is unchanged.

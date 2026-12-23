---
"@agentproto/runtime": minor
"@agentproto/cli": patch
---

Link tasks to the work that closes them. `agent_start` takes a `taskId`: the spawned session is recorded on the task and claims it through the same CAS as `task_claim` (refused for a human-owned, held or `awaiting_approval` task, and when the claim loses a race: the session is then only linked, `taskClaim: "linked-only"`). Pull requests a session opens are recorded on its tasks as `prs` (`linkedBy`: `spawn`, `claim`, `closing-word` for `Closes task_…`, `mention`), and survive the session leaving the registry. The PR sweep now follows the PRs linked on open tasks with a rotating cursor, emits `pr:settled`, and writes the final `state`/`mergedAt` on the tasks. The CLI adds `makePrTextReader` (a PR's title, branch and body) behind a new `readPrText` gateway option; the periodic sweep still asks only `state,mergedAt`.

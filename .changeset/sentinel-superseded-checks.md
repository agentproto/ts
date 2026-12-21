---
"@agentproto/sentinel": patch
"@agentproto/runtime": patch
---

Sentinel: no more false "CI failure" when a check run was cancelled by a newer run of the same check on the same head (a workflow with `cancel-in-progress` that runs on `opened` then on `edited`). Both local-gh scopes (repo GraphQL and per-PR REST) now judge each check by its newest run, like GitHub's merge box. Replayed feed events now claim the (session, event) pair like live ones, so two watches of the same PR for the same session no longer deliver the same replayed event twice. `fetchPrStatus` keeps each check run's `id`.

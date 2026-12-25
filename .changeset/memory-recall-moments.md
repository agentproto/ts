---
"@agentproto/memory": minor
"@agentproto/runtime": minor
"@agentproto/harness": patch
"@agentproto/cli": minor
"@agentproto/skill-pack-agentproto": patch
---

AIP-72 recall. A feedback item can carry `recall`: it is shown again, in a
bounded block, at the moments it lists, and each hand-over is journalled in
the store. New `memory_recall` tool; `memory_list` and `memory_read` take
`stats: true`. An item with `recall` and `evidence.trust: owner` is committed,
superseded or archived only by the operator calling directly. A native memory
capture no longer proposes a change that would drop an item's `recall`.

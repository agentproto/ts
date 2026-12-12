---
"@agentproto/apps": minor
"@agentproto/runtime": minor
---

maintain: every report now ends in an action. An agreed verdict under the line-coverage guard (dry run or apply) lands in the human decision queue with one ready-to-run operator script, also written to `~/.agentproto/branch-gc/<repo>/approve-<date>.sh`: it bundles every queued ref minus base, then runs one `agentproto branch gc approve <sha>` per tip with its coverage in a comment. Each salvage `pr-candidate` gets its `gh pr create` command, each `stale-salvage` a "re-review or abandon" line with its age. New config `maintain.salvage.openDraftPrs` (default false, or the `openDraftPrs` input) opens pushed candidates as draft PRs.

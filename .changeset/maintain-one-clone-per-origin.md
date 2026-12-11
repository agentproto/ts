---
"@agentproto/runtime": patch
"@agentproto/cli": patch
---

`agentproto maintain --all` and `maintain_run`: keep one checkout per `origin` (normalised to `host/owner/repo`, SSH aliases folded). A named repo wins, then a registered workspace, then the most recent `FETCH_HEAD`; the other clones are listed in `skipped` as `clone-of:<repo>` instead of being reviewed (and applied) from stale remote refs.

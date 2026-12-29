---
"@agentproto/sentinel": patch
"@agentproto/runtime": patch
---

`sentinel_watch` asks the provider whether it can watch before it answers. With `gh` missing or logged out of github.com, `local-gh` now refuses with `provider_not_ready` and says to run `gh auth login`, instead of recording an `active` watch that never delivers.

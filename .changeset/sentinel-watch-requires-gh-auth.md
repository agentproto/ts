---
"@agentproto/sentinel": minor
"@agentproto/runtime": patch
---

`sentinel_watch` asks the provider whether it can watch before it answers. With `gh` missing or logged out of github.com, `local-gh` now refuses with `provider_not_ready` and says to run `gh auth login`, instead of recording an `active` watch that never delivers. The same holds for a webhook-target `POST /sentinels`.

The automatic watch on a session's PR is still recorded, but listed `awaiting_login` (with what to run) and turns `active` by itself once `gh` is logged in.

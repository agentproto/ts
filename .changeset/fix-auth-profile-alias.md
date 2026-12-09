---
"@agentproto/runtime": patch
---

`agent_start`: a spawn that names a billing profile through `auth.profile` / `auth.profileRef` now bills that profile instead of silently falling back to the harness default preset. Those two keys are folded into `access.profileRef` (a deprecated alias, reported in the spawn result's `warnings`); naming two different profiles at once is refused with `access_profile_conflict`; other unknown `auth` keys are reported and dropped; and when the account does come from the harness default preset, the spawn result now warns which preset and profile were applied. `POST /sessions/agent` keeps the alias instead of dropping it and warns about unknown `auth` keys too.

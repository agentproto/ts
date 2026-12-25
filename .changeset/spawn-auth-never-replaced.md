---
"@agentproto/runtime": minor
---

`agent_start` and `POST /sessions/agent` no longer replace the account a request asks for in `auth` or `access` without saying so. An explicit credential (`auth.mode` with its matching `auth.token` or `auth.apiKey`) is now billed instead of the default preset's profile. Any other `auth.token`, `auth.apiKey`, `auth.source` or mismatched `auth.mode` next to a billing profile is refused with `access_profile_conflict`, and the message names `access.profileRef`. An `access` block that names no known key is refused, and over HTTP an `auth` or `access` that is not an object answers 400.

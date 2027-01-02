---
"@agentproto/auth": patch
"@agentproto/runtime": patch
"@agentproto/cli": patch
---

One invalid entry in `auth-profiles.json` no longer empties the profile list, and the next write no longer drops every other profile.

- An entry that cannot be read is skipped with a warning naming the profile and the fields, and is written back unchanged. `auth_profile_create` does not replace it, and the credential slot it points at is neither deleted nor re-keyed.
- A file that cannot be read at all is never rewritten: writes fail with the reason, and the file is copied aside.
- Writes replace the file by rename, with mode 0600.

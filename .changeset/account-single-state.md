---
"@agentproto/accounts": minor
"@agentproto/auth": minor
"@agentproto/runtime": minor
"@agentproto/cli": minor
"@agentproto/secrets": patch
"@agentproto/adapter-opencode": patch
---

One state per account, login and quota together: `ok`, `expiring`, `exhausted`, `probing`, `login_required` (expired, missing or rejected) or `unknown`. `account_health_list` and `agentproto accounts health` show it for every enabled auth profile, and the daemon announces each change once as an `account.state` event on `/events`.

A stored login that cannot be read right now (a locked keychain) is `unknown`, no longer `expired`: `inspect` marks it `undetermined`. `agentproto auth connect` now recognises a daemon that has no login route and says to update it.

The macOS keychain source of a recipe is read without blocking the process, within 15 seconds; past that it is unreadable, not absent.

---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

One lock for the writers of `config.json` (`updateConfig`, `withConfigLock`), held by the operating system through a SQLite exclusive transaction on `<config>.lock`: it is dropped when its holder exits, however it exits, so nothing is ever stale. The phone connection `allow`/`revoke`, the `config_set` tool, `agentproto config set|unset` and the account-slot swap and prefer take it, so one never writes back an old copy over another's change; `config_set` also refuses to write over a change made to the file between its read and its write. A writer waits up to 5 seconds, then refuses without writing, and without `node:sqlite` it refuses too. `config_set` gains the error code `write_failed` (HTTP 503) for those refusals.

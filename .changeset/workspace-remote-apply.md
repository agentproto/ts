---
"@agentproto/cli": minor
---

`agentproto workspace remote apply <slug>` makes git in the local checkout use the workspace's registered URL and stored token, for that repository only (`--block-ssh` also disables ssh there, `--revert` undoes it). `agentproto workspace remote verify <slug>` checks, without pushing, that the token writes to that repository, to no other one, and does not expire soon.

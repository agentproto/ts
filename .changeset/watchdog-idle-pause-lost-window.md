---
"@agentproto/sandbox-e2b": minor
"@agentproto/cli": minor
---

`agentproto sandbox watch`: a healthy box that is paused (the provider's idle pause) is no longer treated as down, so it is never alerted on or cold-restarted; a real failure after its wake-up is still seen. When a frozen box refuses the pause, the pause is retried a bounded number of times before giving up. The "back" notice no longer claims a complete history when the resumed disk may be older than the freeze: with the new `--history-stamp-command` it names the lost period, without it it says the disk may be older. Every text the watchdog sends, including the pieces inside notices, now goes through `--messages-file`, and an unknown key in that file is a usage error.

---
"@agentproto/cli": patch
---

Handle transient launchd busy errors during daemon service reload and recover missing or busy launchd jobs on start/restart instead of reporting a false success or a misleading reinstall hint.

---
"@agentproto/runtime": patch
---

`agentproto host health` and `host load` no longer count unrelated processes as orphans. On macOS every service or app started by `launchd` has pid 1 as its parent, so a normal desktop reached WARN or CRIT with nothing to clean up. A process is now an orphan only when it carries a dead session's marker, or when it hangs off pid 1 and is a build tool or dev server, or runs in a deleted directory. The session marker is also read for every candidate instead of the 30 largest, so a small leftover is no longer hidden by bigger services.

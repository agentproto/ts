---
"@agentproto/runtime": minor
---

Generalize `notifyParentOnCrash` into `notifyParent` (`turn-end`, `awaiting-input`, `exited`): the supervisor-notify subscriber now pushes child turn-end and awaiting-input notices (plus crashes, which stay implied) into the parent session, with the same never-interrupt delivery. `notifyParentOnCrash` remains as the crash-only spelling.

---
"@agentproto/runtime": patch
---

Past half of its heap limit, the daemon writes its `[heap]` log line every 10 seconds instead of every 5 minutes, until it is back under 40 %. The line also gives the age of the oldest open request of each route (`openRequestsOldestSec=`). A daemon that runs out of memory now leaves a trail of what it was doing.

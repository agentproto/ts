---
"@agentproto/runtime": patch
---

Startup re-sync of changed local APP.md files now reconciles app service owners like `app_install` and `app_resync`: services removed from the manifest are stopped and dropped, unchanged ones keep running, and new ones are started. Install/resync results now report stopped services in `services.removed`.

---
"@agentproto/runtime": patch
---

Every held permission request and question gets its own daemon id (`perm_<uuid>`), never given again, whatever id its driver uses; the driver's id is kept aside and only used to answer that driver. `permissions_list`, `permissions_respond`, `/permissions`, events and transcripts carry the daemon's id.

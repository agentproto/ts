---
"@agentproto/runtime": patch
---

Session registry files are now serialized row by row into off-heap bytes, so a write no longer builds the whole file as JavaScript strings, and the cached text of unchanged history rows is no longer dropped for registries above 32 MB (ceiling now 128 MB). Near the heap limit the daemon also logs `[heap-top]` lines naming the code that allocated what is still live (`AGENTPROTO_HEAP_SAMPLING=0` turns it off).

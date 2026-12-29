---
"@agentproto/runtime": patch
---

`app_data_write` checks where a new file would really land: for a path that does not exist yet, the nearest existing parent is resolved and must stay inside the app's data folder; a link that points nowhere is refused; the check is repeated just before the write.

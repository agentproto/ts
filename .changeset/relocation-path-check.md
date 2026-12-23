---
"@agentproto/runtime": minor
---

`app_data_relocate` now runs a read-only path check on the verified copy before it switches the record. In the copied `.json` and `.jsonl` files it lists `../` path values that opened something from the old place and no longer do, and absolute paths into the old data dir, with file and field, in a new `pathCheck` entry of the report. It never rewrites a file and never blocks the move. The check is bounded in files, size and time, skips unreadable files and invalid JSON, and says in `cut` when it stopped early.

---
"@agentproto/runtime": patch
---

Harness presets are no longer wiped by a bad file. One invalid entry used to make the whole file read as empty, and the next write dropped every preset. Now an invalid entry is skipped with a warning that names it and is written back untouched, a file that cannot be read at all is never rewritten (the write is refused and a copy is left next to it), and writes are atomic.

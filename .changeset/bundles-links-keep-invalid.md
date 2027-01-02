---
"@agentproto/runtime": patch
---

One invalid entry in `bundles.json` or `llm-endpoint-links.json` no longer gets other entries, or itself, dropped at the next write.

- An entry that cannot be read is skipped with a warning naming it, and is written back unchanged. `bundle_create` does not replace such a bundle; `bundle_delete`, and setting or clearing a link, still act on the one you name.
- A file that cannot be read at all is never rewritten: writes fail with the reason, and the file is copied aside.
- Writes replace the file by rename, with mode 0600.

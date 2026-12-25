---
"@agentproto/cli": patch
---

`agentproto app validate` now accepts `imported:<alias>/<tool>` entries in `ui.tools`. A malformed form (`imported:`, `imported:x`, `imported:/y`, `imported:x/`) is still an error, with a message naming the expected shape.

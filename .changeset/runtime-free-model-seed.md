---
"@agentproto/runtime": patch
---

The default rotation seed now contains only zero-priced models: the paid `opencode-go/glm-5.3-flash` entry was removed and replaced by the free `opencode/big-pickle`, keeping three rotation targets. On load, a stored default-rotation list that still equals the previous seed is migrated to the current seed, while a user-edited list is left untouched.

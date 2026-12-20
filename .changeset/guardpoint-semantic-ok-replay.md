---
"@agentproto/guardpoint": patch
---

Apply `outcome: "ok"` consistently for semantic rules in evaluation and replay. Semantic exemption rules now resolve to `pass` (instead of being treated as faults) the same way structural exemptions do, so replay no longer reports false-positive fires for semantic `ok` rules.

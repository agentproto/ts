---
"@agentproto/runtime": patch
---

When an agent spawns a child on the same harness and no model or access is specified by the caller, a favorite, or a space default, the child inherits the parent session model and access profile. Explicit caller, favorite, or space-default choices still win, a different harness does not inherit, and no access is copied when the parent has none.

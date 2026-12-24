---
"@agentproto/runtime": patch
---

Sessions launched from an agent manifest no longer carry their launch prompt as the checkpoint goal. The goal comes from the handoff answer, or the last assistant message and open tasks; a leading resume block still stays the goal.

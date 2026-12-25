---
"@agentproto/runtime": patch
---

Sessions launched from an agent manifest no longer carry their launch prompt as the checkpoint goal. The goal comes from the handoff answer, or else the open tasks, else the last assistant message; a leading resume block (continued, resumed or restart handoff) still stays the goal.

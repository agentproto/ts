---
"@agentproto/runtime": patch
---

Share one walk over agent cards (workspace `.agents/` and installed apps' bundled agents) between the `on` scanner and later readers. One card wins per agent id: a workspace card wins over an app card. Behaviour change: when two installed apps ship the same agent id, neither card is read any more (it used to read both) and the conflict is reported as a refused `on` entry.

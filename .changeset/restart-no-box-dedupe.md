---
"@agentproto/session-presets": patch
"@agentproto/runtime": patch
---

A sandbox session restart opts its box agent_start out of implicit dedup-by-label, so the box no longer answers it with the earlier killed row (#3071).

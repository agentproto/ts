---
"@agentproto/cli": patch
"@agentproto/runtime": patch
---

On macOS, swap no longer gates memory pressure: the command guard and `agentproto host health` use the free-memory percentage reported by `memory_pressure` (with the load average for the command guard) and keep swap as a reported number. Linux keeps its combined swap-and-available-RAM limit. Refusal messages now name only the measure that caused the refusal.

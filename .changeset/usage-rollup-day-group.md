---
"@agentproto/runtime": minor
---

`usage_rollup` accepts `groupBy: ["day"]`, which adds a `byDay` series: spend per UTC calendar day, sparse (days without usage are absent) and sorted ascending. It is opt-in and the default breakdowns are unchanged.

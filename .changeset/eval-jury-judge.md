---
"@agentproto/eval": minor
---

New `juryJudge`: a `JudgeFn` backed by `@agentproto/jury`. It builds a jury request from the output and the grading criteria (one default criterion, or a list), runs it through an injected `JurorPort`, and returns the verdict in the `[0, 1]` shape. When the jurors did not agree, the verdict says so (`agreed: false`, `score: null`, `passed: false`) instead of averaging, and the complete jury report rides along as `report`.

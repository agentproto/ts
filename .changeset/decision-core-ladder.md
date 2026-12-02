---
"@agentproto/decision": minor
"@agentproto/runtime": patch
---

decision: a browser-safe `@agentproto/decision/core` (first step toward AIP-65): a strict `when` schema that rejects unknown keys at every level, `lt` and `gt` leaves, the Judge contract, a synchronous rules judge, the pick rules, a ladder (`runDecision`) with a per-rung deadline where a late judge becomes `unavailable`, sampled decision records through an injected `DecisionSink` (fallbacks, disagreements and fired rules are always kept), digests with an injected hasher, and `createJevJudge`. The legacy `decide()` now runs on the ladder with unchanged results. runtime: `createResolvedJevJudge` wires the package Jev judge to the host's key and config resolution.

---
"@agentproto/guardpoint": minor
---

Add two pattern directives for runtime word overlap and per-sentence exclusion. `#! require-words: <fact>` matches a sentence when it shares a folded word with a string-array fact supplied in the projection, and `#! alone: <companion>` exposes `form.<stem>.alone` when a sentence matches a file but not its named companion. Packs that do not use the new directives keep the same digest and verdicts.

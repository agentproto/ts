---
"@agentproto/reach": minor
---

Add the CONVERSE contract (`converse/v1`) next to REACH: `ConverseInbound`, `ConverseOrigin` (with `author.verifiedBy`), `ConverseReply` with its audience, `ConverseCapabilities`, the normalized `undelivered` reasons, and strict parsers (`parseConverseInbound`, `parseConverseReply`, `parseConverseCapabilities`) plus origin-matching and capability checks. `ReachCapabilities` is unchanged.

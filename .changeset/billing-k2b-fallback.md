---
"@agentproto/billing": minor
---

Overdraft limits follow AIP-74 as amended by agentproto#214: a manifest limit is an integer from 0 to 9007199254740991 or the word `unlimited` (never `null`, `Unlimited`, -1 or a fraction; a map whose keys normalise to one asset is refused), and a limit absent at every tier is 0 (prepaid), even when `overdraft` names the asset. `resolveLimit` / `accountLimit` return `number | "unlimited"`: the smallest open offer that carries a value wins and an integer beats `unlimited`, a 0 masks an `unlimited` below it, an account `unlimited` beats a bounded offer. New pure `spendCapacity` (O1).

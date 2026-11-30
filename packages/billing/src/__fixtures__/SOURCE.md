# Fixtures

`BILLING.schema.json` is the AIP-74 schema, `specs/resources/aip-74/draft/BILLING.schema.json`
from the canonical registry, a byte copy taken at agentproto/agentproto commit
`9fe21cb3c22ac1daeeefa143f7a7786bcb6744c7` (main, after agentproto/agentproto#214, the overdraft
fallback amendment). The draft now carries everything `schema.ts` mirrors: `discounts`,
`subscription.trial`, the usage `preflight` / `payer` / `caps`, and `overdraft` (`$defs/overdraftLimits`:
an integer from 0 to 9007199254740991, or the word `unlimited`, never `null`). Re-copy the whole
file from the draft on the next amendment and update the commit above.

The base is not the repo-wide pin in `specs/canonical.lock.json`, which may be older: this
fixture follows the AIP-74 draft as the parser needs it, in the same change as the parser.

`examples/*.BILLING.md` are test data copied from the AIP-74 draft
(pull request agentproto/agentproto#170, branch `aip-74-billing`, commit
`e449783d3ef80a3b80f33c84ddc29965f83b8508`), neutralized (no private product names or internal file references); they are not byte copies of the canonical examples.

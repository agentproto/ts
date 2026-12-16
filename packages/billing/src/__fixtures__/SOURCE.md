# Fixtures

`BILLING.schema.json` is the AIP-74 schema, `specs/resources/aip-74/draft/BILLING.schema.json`
from the canonical registry, a byte copy taken at agentproto/agentproto commit
`bba3ca0368b4c5297627706371017548a66a257c` (the canonical commit pinned by
`specs/canonical.lock.json`, after AIP-74's `$defs/rate` factorisation and the
earlier agentproto/agentproto#216, #214, and #215 amendments). The draft now carries everything `schema.ts` mirrors: `discounts`,
`subscription.trial`, the usage `preflight` / `payer` / `caps`, and `overdraft` (`$defs/overdraftLimits`:
an integer from 0 to 9007199254740991, or the word `unlimited`, never `null`; a key of fiat form is refused by `propertyNames` `not fiatRef`). Re-copy the whole
file from the draft on the next amendment and update the commit above.

The fixture is a byte copy of `specs/resources/aip-74/draft/BILLING.schema.json` at the
repo-wide pin in `specs/canonical.lock.json`, and therefore carries the same `overdraft` and
`$defs/rate` definitions the parity cases mirror.

`examples/*.BILLING.md` are test data copied from the AIP-74 draft
(pull request agentproto/agentproto#170, branch `aip-74-billing`, commit
`e449783d3ef80a3b80f33c84ddc29965f83b8508`), neutralized (no private product names or internal file references); they are not byte copies of the canonical examples.

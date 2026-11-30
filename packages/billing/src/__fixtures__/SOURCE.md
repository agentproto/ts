# Fixtures

`BILLING.schema.json` is the AIP-74 schema, `specs/resources/aip-74/draft/BILLING.schema.json`
from the canonical registry, a byte copy taken at agentproto/agentproto commit
`9295659988241bb923f95bf3a5ddb1f69123e98e` (main, after agentproto/agentproto#216, the one-case asset ref, #214, the overdraft
fallback amendment, and #215, no overdraft on a fiat asset). The draft now carries everything `schema.ts` mirrors: `discounts`,
`subscription.trial`, the usage `preflight` / `payer` / `caps`, and `overdraft` (`$defs/overdraftLimits`:
an integer from 0 to 9007199254740991, or the word `unlimited`, never `null`; a key of fiat form is refused by `propertyNames` `not fiatRef`). Re-copy the whole
file from the draft on the next amendment and update the commit above.

The base is NOT the repo-wide pin: `specs/canonical.lock.json` pins agentproto/agentproto at
`0b908f59…`, whose vendored `specs/resources/aip-74/draft/BILLING.schema.json` has no `overdraft`.
This fixture is ahead of that pin on purpose. Re-copying the draft from the pin would silently drop
`overdraft` from the fixture (and fail the parity cases): move `canonical.lock.json` to a commit at or
after 9295659 (the vendoring sync, `pnpm sync-specs`) first, then re-copy.

`examples/*.BILLING.md` are test data copied from the AIP-74 draft
(pull request agentproto/agentproto#170, branch `aip-74-billing`, commit
`e449783d3ef80a3b80f33c84ddc29965f83b8508`), neutralized (no private product names or internal file references); they are not byte copies of the canonical examples.

# Fixtures

`BILLING.schema.json` is a byte copy of the vendored AIP-74 draft at
`specs/resources/aip-74/draft/BILLING.schema.json`. Its fixed conversion ratio
incorporates the canonical amendment from agentproto/agentproto@1c056ec2646a2e9419052776386028c1740e2995.
Re-copy the fixture when the vendored draft changes.

`examples/*.BILLING.md` are test data copied from the AIP-74 draft
(pull request agentproto/agentproto#170, branch `aip-74-billing`, commit
`e449783d3ef80a3b80f33c84ddc29965f83b8508`), neutralized (no private product names or internal file references); they are not byte copies of the canonical examples.

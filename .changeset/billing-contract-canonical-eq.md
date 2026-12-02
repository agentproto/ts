---
"@agentproto/billing": patch
---

The state, overdraft and STORE-CONC contract suites compare records whatever their key order. A store that keeps records in a JSONB column reads them back with keys reordered, and `billingStateContractCases` failed it on STATE-ACCESS although the record was the same.

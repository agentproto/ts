---
"@agentproto/billing": patch
---

An offer's overdraft tier now applies only while its period is open (`periodIsOpen`: `active` before its end, `past_due` before its grace ends, never `closed`); `activeFeatures` uses the same definition. The `overdraft` limit is bounded by `Number.MAX_SAFE_INTEGER` in the JSON schema fixture, as in zod. New storage contract case STORE-COMP-COMMIT.

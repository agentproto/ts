---
"@agentproto/billing": patch
---

Wire overdraft compensation into every credit-entry path (grant/top-up, renewal includes, transfers, refund-reversal and dispute-win give-backs) so credits landing on an indebted account extinguish the debt in the same commit.

---
"@agentproto/billing-stripe": patch
---

`billing-stripe` conformance rules: add SET-24 and SET-25, covering a refund and a dispute that arrive after part of the purchase has been consumed. Both assert the core's reclaim floor takes back only what is left of the payment (never the bonus, never below zero) and that the journal keeps the cause trace with its origin. SET-24 documents that its floor lives in the core (the naive translation names the same refund), and SET-25 additionally covers the dispute's freeze on open, the trace origins, and the late win reinstating only the amount the loss took.

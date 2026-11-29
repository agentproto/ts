---
"@agentproto/billing": minor
---

**Breaking (pre-1.0 minor).** `settle` and `release` on a hold that nothing wrote now answer `status: "absent"` (zero `charged` and `released`, nothing written) instead of `released`, so they agree with `reconcile`, which already answers `absent` for such a hold; `released` is kept for a real release, which carries a release entry. The type `SettleResult["status"]` gains `"absent"`.

Migration for a host: a `switch` or comparison on `SettleResult.status` must handle `"absent"`. Treat it like a hold that was never opened: nothing was reserved, nothing was captured, nothing was given back, and the usage you passed comes back as `overrun` for you to debit through your own path. Code that counted `released` as "the reserve went back" must no longer count `absent` as that. A host that implements `HoldEngine` itself returns `absent` in the same case to keep passing `holdsContractCases`.

`holdsContractCases` gains HOLD-11 (settle and release on an absent hold), HOLD-12 (`reconcile` answers `released` and `confirmed`), HOLD-13 (a sweep whose close stays uncertain) and HOLD-14 (the `denied` reasons `invalid_amount`, `insufficient_funds`, `key_conflict`). `HoldsContractContext` gains an optional `engineFor(storage, asset)`; without it the `key_conflict` part of HOLD-14 is skipped.

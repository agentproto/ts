---
"@agentproto/billing": minor
---

**Breaking (pre-1.0 minor).** Holds: add the `uncertain` outcome and `HoldEngine.reconcile`. Breaks code that implements or wraps `HoldEngine` (the port gains a required `reconcile(accountId, holdId)` method) and for exact-shape checks on results: `HoldResult` now carries `status` (`reserved`, `denied`, `uncertain`; `ok` is unchanged and is `true` only for `reserved`), `SettleResult` carries `status` (`confirmed`, `released`, `uncertain`). When the journal write throws, `hold` and `settle`/`release` answer `uncertain` instead of throwing: it never authorizes work and never counts as paid or given back; replay with the same key or call `reconcile`, which reports `reserved`, `confirmed`, `released` or `absent` from the journal. `sweep` skips holds whose close was uncertain. `holdsContractCases` gains HOLD-8 to HOLD-10; HOLD-1 to HOLD-7 are unchanged, and hosts that wrap the engine must now implement `reconcile` to run the suite.

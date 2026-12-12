---
"@agentproto/runtime": minor
"@agentproto/cli": patch
---

Unify session status classification in a pure, browser-safe module. New subpath `@agentproto/runtime/session-status` exports `fineStatusFor` (14 fine statuses), `presenceOf`, `sectionOf`, `presenceFor`, `countSessions`, `deriveChildrenBusy`, `FINE_STATUS_RANK`, `busierFineStatus`, `isOlderThan` and `isOutcomeCompleted`, with no `node:` imports. `session-presence` becomes a facade over it (same exports plus `resolveAttentionDelaySec`).

Behaviour changes in `presenceFor` (and so in the CLI sessions table and the editor tree): `awaitingInput` without a derived question reads quiet (a held permission stays attention); `pendingBgTasks` alone reads quiet instead of tending; live `backgroundTasks`, a non-empty `waitingOn` with a target or deadline, and an idle session with `watchers` read tending; a busy session with `stalledSinceMs` (or silent for 10 minutes with nothing pending) reads attention; a `running` row with `processAlive: false` reads attention.

The CLI sessions table now derives its presence input type from the runtime `SessionStatusInput`, so every field the classifier reads is part of its contract (type-only change).
